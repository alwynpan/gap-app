'use strict';

/**
 * Deterministic concurrency tests against a real PostgreSQL.
 *
 * The rest of the integration suite runs requests sequentially, so it proves
 * the single-writer result and nothing about interleaving. Every concurrency
 * defect this project has shipped needed two transactions overlapping inside
 * one lock window, and the only guard against them today is a unit assertion on
 * the shape of the emitted SQL — which passes for any rewrite that keeps the
 * shape while losing the behaviour.
 *
 * Interleaving is forced rather than hoped for. A separate connection holds a
 * row lock, every contender is started and confirmed to be waiting on a lock,
 * and only then is the row released. The contenders' transactions therefore
 * always overlap.
 */

const { buildTestServer, closeTestServer } = require('./helpers/server');
const {
  cleanDatabase,
  createUser,
  createSubject,
  createAssignment,
  createGroup,
  addUserToSubject,
  addUserToGroup,
  loginAs,
  getPool,
} = require('./helpers/db');

const UserGroup = require('../../src/models/UserGroup');
const Assignment = require('../../src/models/Assignment');
const Subject = require('../../src/models/Subject');
const User = require('../../src/models/User');
const Group = require('../../src/models/Group');
const PasswordResetToken = require('../../src/models/PasswordResetToken');

// These tests are about locks, so the account that makes the change does not matter
const AUDIT = { actorId: '00000000-0000-4000-8000-00000000000a' };

let app;
let subject;
let assignment;

beforeAll(async () => {
  app = await buildTestServer();
});

afterAll(async () => {
  await closeTestServer(app);
});

beforeEach(async () => {
  await cleanDatabase();
  subject = await createSubject({ name: 'RaceSubject' });
  assignment = await createAssignment({ subjectId: subject.id, name: 'RaceAssignment' });
});

/** Poll pg_stat_activity until `n` backends are blocked waiting on a lock. */
async function waitForBlockedBackends(n, timeoutMs = 5000) {
  const pool = getPool();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
       WHERE wait_event_type = 'Lock' AND datname = current_database()`
    );
    if (rows[0].waiting >= n) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`only ${rows[0].waiting} of ${n} backends blocked within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Run `contenders` concurrently, all blocked before any can finish.
 *
 * `lockSql`/`lockParams` name the row the blocker holds. Each contender must end
 * up waiting, either on that row or behind another contender. They start one at
 * a time, so contenders waiting on the same row are served in the order given.
 *
 * Resolves to one settled result per contender, in the order given.
 */
async function raceOnLock(lockSql, lockParams, contenders) {
  const pool = getPool();
  const blocker = await pool.connect();
  const running = [];
  try {
    await blocker.query('BEGIN');
    await blocker.query(lockSql, lockParams);

    for (const fn of contenders) {
      running.push(
        fn().then(
          (value) => ({ ok: true, value }),
          (err) => ({ ok: false, err })
        )
      );
      await waitForBlockedBackends(running.length);
    }

    await blocker.query('COMMIT');
    return await Promise.all(running);
  } catch (err) {
    // Unblock the contenders, or their locks leak into the next test.
    await blocker.query('ROLLBACK');
    await Promise.all(running);
    throw err;
  } finally {
    blocker.release();
  }
}

const seatsTaken = async (groupId) => {
  const { rows } = await getPool().query('SELECT COUNT(*)::int AS n FROM user_groups WHERE group_id = $1', [groupId]);
  return rows[0].n;
};

describe('Concurrent group placement', () => {
  jest.setTimeout(60000);

  // Counting members inside the locking SELECT uses a snapshot from before the
  // lock wait, so both writers would see the last seat as free.
  it('refuses the second writer when two users race for the last seat', async () => {
    const group = await createGroup({ assignmentId: assignment.id, name: 'OneSeat', maxMembers: 1 });
    const a = await createUser({ username: 'racer_a', email: 'racer_a@test.com', role: 'user' });
    const b = await createUser({ username: 'racer_b', email: 'racer_b@test.com', role: 'user' });
    await addUserToSubject(a.id, subject.id);
    await addUserToSubject(b.id, subject.id);

    const results = await raceOnLock(
      'SELECT 1 FROM groups WHERE id = $1 FOR UPDATE',
      [group.id],
      [
        () => UserGroup.assignUserToGroup(a.id, group.id, {}, AUDIT),
        () => UserGroup.assignUserToGroup(b.id, group.id, {}, AUDIT),
      ]
    );

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok).err.statusCode).toBe(409);
    expect(await seatsTaken(group.id)).toBe(1);
  });

  it('keeps a larger group within max_members under simultaneous joins', async () => {
    const group = await createGroup({ assignmentId: assignment.id, name: 'TwoSeats', maxMembers: 2 });
    const users = [];
    for (const name of ['rc1', 'rc2', 'rc3', 'rc4']) {
      const u = await createUser({ username: name, email: `${name}@test.com`, role: 'user' });
      await addUserToSubject(u.id, subject.id);
      users.push(u);
    }

    const results = await raceOnLock(
      'SELECT 1 FROM groups WHERE id = $1 FOR UPDATE',
      [group.id],
      users.map((u) => () => UserGroup.assignUserToGroup(u.id, group.id, {}, AUDIT))
    );

    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(await seatsTaken(group.id)).toBe(2);
  });

  describe.each([
    ['a suspension', (subjectId, userId) => Subject.setMemberEnabled(subjectId, userId, false, {}, AUDIT)],
    ['a removal', (subjectId, userId) => Subject.removeUser(subjectId, userId, { regularUsersOnly: true }, AUDIT)],
  ])('when a placement races %s of the same member', (_name, endMembership) => {
    let group;
    let victim;

    beforeEach(async () => {
      group = await createGroup({ assignmentId: assignment.id, name: 'SuspendRace', maxMembers: 5 });
      victim = await createUser({ username: 'victim', email: 'victim@test.com', role: 'user' });
      await addUserToSubject(victim.id, subject.id);
    });

    const place = () => UserGroup.assignUserToGroup(victim.id, group.id, {}, AUDIT);
    const end = () => endMembership(subject.id, victim.id);
    const race = (contenders) =>
      raceOnLock(
        'SELECT 1 FROM user_subjects WHERE user_id = $1 AND subject_id = $2 FOR UPDATE',
        [victim.id, subject.id],
        contenders
      );
    const expectNoMembershipOrSeat = async () => {
      expect(await Subject.isMember(subject.id, victim.id)).toBe(false);
      expect(await seatsTaken(group.id)).toBe(0);
    };

    it('refuses the placement when it commits first', async () => {
      const [ending, placement] = await race([end, place]);

      expect(ending).toEqual({ ok: true, value: true });
      expect(placement.ok).toBe(false);
      expect(placement.err.statusCode).toBe(403);
      await expectNoMembershipOrSeat();
    });

    it('removes the new seat when the placement commits first', async () => {
      const [placement, ending] = await race([place, end]);

      expect(placement.ok).toBe(true);
      expect(ending).toEqual({ ok: true, value: true });
      await expectNoMembershipOrSeat();
    });
  });

  describe('when a promotion to staff races a change to the same student', () => {
    let group;
    let student;
    let managerRoleId;

    beforeEach(async () => {
      group = await createGroup({ assignmentId: assignment.id, name: 'PromoteRace', maxMembers: 5 });
      student = await createUser({ username: 'student', email: 'student@test.com', role: 'user' });
      await addUserToSubject(student.id, subject.id);
      const { rows } = await getPool().query(`SELECT id FROM roles WHERE name = 'subject_manager'`);
      managerRoleId = rows[0].id;
    });

    const place = () => UserGroup.assignUserToGroup(student.id, group.id, {}, AUDIT);
    const promote = () => User.update(student.id, { roleId: managerRoleId }, AUDIT);
    const suspendAsManager = () =>
      Subject.setMemberEnabled(subject.id, student.id, false, { regularUsersOnly: true }, AUDIT);
    const removeAsManager = () => Subject.removeUser(subject.id, student.id, { regularUsersOnly: true }, AUDIT);
    const race = (contenders) => raceOnLock('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [student.id], contenders);

    it('refuses the placement when the promotion commits first', async () => {
      const [promotion, placement] = await race([promote, place]);

      expect(promotion.ok).toBe(true);
      expect(placement.ok).toBe(false);
      expect(placement.err.statusCode).toBe(403);
      expect(await seatsTaken(group.id)).toBe(0);
    });

    it('removes the new seat when the placement commits first', async () => {
      const [placement, promotion] = await race([place, promote]);

      expect(placement.ok).toBe(true);
      expect(promotion.ok).toBe(true);
      expect(await seatsTaken(group.id)).toBe(0);
    });

    it('refuses a removal by a manager when the promotion commits first', async () => {
      const [promotion, removal] = await race([promote, removeAsManager]);

      expect(promotion.ok).toBe(true);
      expect(removal.ok).toBe(false);
      expect(removal.err.statusCode).toBe(403);
      expect(await Subject.isMember(subject.id, student.id)).toBe(true);
    });

    it('allows a removal by a manager that commits before the promotion', async () => {
      const [removal, promotion] = await race([removeAsManager, promote]);

      expect(removal).toEqual({ ok: true, value: true });
      expect(promotion.ok).toBe(true);
      expect(await Subject.isMember(subject.id, student.id)).toBe(false);
    });

    it('refuses a suspension by a manager when the promotion commits first', async () => {
      const [promotion, suspension] = await race([promote, suspendAsManager]);

      expect(promotion.ok).toBe(true);
      expect(suspension.ok).toBe(false);
      expect(suspension.err.statusCode).toBe(403);
      expect(await Subject.isMember(subject.id, student.id)).toBe(true);
    });
  });

  // Deletion queues first, so it holds the assignment when it cascades. A
  // placement that locked the group before the assignment would deadlock here.
  it('does not deadlock when a placement races deletion of the parent assignment', async () => {
    const group = await createGroup({ assignmentId: assignment.id, name: 'DeleteRace', maxMembers: 5 });
    const u = await createUser({ username: 'dr1', email: 'dr1@test.com', role: 'user' });
    await addUserToSubject(u.id, subject.id);

    const [deletion, placement] = await raceOnLock(
      'SELECT 1 FROM assignments WHERE id = $1 FOR UPDATE',
      [assignment.id],
      [() => Assignment.delete(assignment.id, AUDIT), () => UserGroup.assignUserToGroup(u.id, group.id, {}, AUDIT)]
    );

    expect(deletion.ok).toBe(true);
    expect(placement.ok).toBe(false);
    expect(placement.err.statusCode).toBe(404);

    const { rows } = await getPool().query(
      `SELECT (SELECT COUNT(*) FROM assignments WHERE id = $1)::int AS assignments,
              (SELECT COUNT(*) FROM groups WHERE id = $2)::int AS groups`,
      [assignment.id, group.id]
    );
    expect(rows[0]).toEqual({ assignments: 0, groups: 0 });
    expect(await seatsTaken(group.id)).toBe(0);
  });
});

describe('Concurrent deletions', () => {
  jest.setTimeout(60000);

  let red;
  let blue;
  let student;

  beforeEach(async () => {
    red = await createGroup({ assignmentId: assignment.id, name: 'Red' });
    blue = await createGroup({ assignmentId: assignment.id, name: 'Blue' });
    student = await createUser({ username: 'leaver', email: 'leaver@test.com', role: 'user' });
    await addUserToSubject(student.id, subject.id);
    await addUserToGroup(student.id, red.id, assignment.id);
  });

  const historyOf = async (action) => {
    const { rows } = await getPool().query('SELECT details FROM audit_log WHERE action = $1', [action]);
    return rows.map((r) => r.details);
  };
  const takeOutOfGroup = () => UserGroup.removeFromGroup(student.id, assignment.id, red.id, AUDIT);
  const deletions = [
    ['a group', 'group.deleted', () => Group.delete(red.id, AUDIT)],
    ['an assignment', 'assignment.deleted', () => Assignment.delete(assignment.id, AUDIT)],
    ['a subject', 'subject.deleted', () => Subject.delete(subject.id, AUDIT)],
  ];

  // A plain count before the delete still sees the student who is leaving
  it.each(deletions)('does not count a member who leaves while %s is deleted', async (_name, action, remove) => {
    const results = await raceOnLock(
      'SELECT 1 FROM user_groups WHERE user_id = $1 FOR UPDATE',
      [student.id],
      [takeOutOfGroup, remove]
    );

    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(await historyOf(action)).toEqual([expect.objectContaining({ groupMembers: 0 })]);
    expect(await historyOf('group.member_removed')).toHaveLength(1);
  });

  it.each(deletions.slice(1))(
    'does not count a group that is deleted while %s is deleted',
    async (_name, action, remove) => {
      const results = await raceOnLock(
        'SELECT 1 FROM groups WHERE id = $1 FOR UPDATE',
        [blue.id],
        [() => Group.delete(blue.id, AUDIT), remove]
      );

      expect(results.map((r) => r.ok)).toEqual([true, true]);
      expect(await historyOf(action)).toEqual([expect.objectContaining({ groups: 1, groupMembers: 1 })]);
    }
  );

  it('records a student who leaves while the account is deleted only once', async () => {
    const results = await raceOnLock(
      'SELECT 1 FROM user_groups WHERE user_id = $1 FOR UPDATE',
      [student.id],
      [takeOutOfGroup, () => User.delete(student.id, AUDIT)]
    );

    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(await historyOf('group.member_removed')).toEqual([null]);
    expect(await historyOf('user.deleted')).toHaveLength(1);
  });

  // A suspension holds the membership and then deletes the seat, so a deletion
  // that takes the seat first would deadlock here.
  it.each([
    ['the subject', () => Subject.delete(subject.id, AUDIT)],
    ['the account', () => User.delete(student.id, AUDIT)],
  ])('does not deadlock when a suspension races the deletion of %s', async (_name, remove) => {
    const results = await raceOnLock(
      'SELECT 1 FROM user_subjects WHERE user_id = $1 FOR UPDATE',
      [student.id],
      [() => Subject.setMemberEnabled(subject.id, student.id, false, {}, AUDIT), remove]
    );

    expect(results.map((r) => r.ok)).toEqual([true, true]);
  });
});

describe('Concurrent enrolment', () => {
  // The suspension finds no membership, and the student is added before it
  // continues. Without an early return it would then change a row it never read.
  it('suspends nobody when the student is added after the check', async () => {
    const student = await createUser({ username: 'joiner', email: 'joiner@test.com', role: 'user' });
    const blocker = await getPool().connect();
    try {
      await blocker.query('BEGIN');
      // Holds a suspension that goes on after its check, when it clears the groups
      await blocker.query('LOCK TABLE user_groups IN SHARE ROW EXCLUSIVE MODE');
      const suspension = Subject.setMemberEnabled(subject.id, student.id, false, {}, AUDIT).then(
        (value) => ({ value }),
        (err) => ({ err })
      );
      await Promise.race([suspension, waitForBlockedBackends(1)]);

      await Subject.addUsers(subject.id, [student.id], AUDIT);
      await blocker.query('COMMIT');

      expect(await suspension).toEqual({ value: false });
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }

    expect(await Subject.isMember(subject.id, student.id)).toBe(true);
    const { rows } = await getPool().query('SELECT action FROM audit_log');
    expect(rows.map((r) => r.action)).toEqual(['member.added']);
  });
});

// The route finds the parent, and the parent is gone before the new row is saved.
// The foreign key then refuses the row, which used to answer 500.
describe('Creation while the parent is deleted', () => {
  jest.setTimeout(60000);

  let headers;

  beforeEach(async () => {
    headers = { authorization: `Bearer ${await loginAs(app, 'admin', 'AdminPass123!')}` };
  });

  /** Send the request while `remove` is ahead of it in the queue for the parent. */
  async function postDuringDeletion(table, id, remove, url, payload) {
    const post = async () => {
      const res = await app.inject({ method: 'POST', url: `/api${url}`, headers, payload });
      return { status: res.statusCode, body: res.json() };
    };
    const [deletion, response] = await raceOnLock(
      `SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`,
      [id],
      [remove, post]
    );
    expect(deletion.ok).toBe(true);
    return response.value;
  }
  const postDuringSubjectDeletion = (url, payload) =>
    postDuringDeletion('subjects', subject.id, () => Subject.delete(subject.id, AUDIT), url, payload);
  const postDuringAssignmentDeletion = (url, payload) =>
    postDuringDeletion('assignments', assignment.id, () => Assignment.delete(assignment.id, AUDIT), url, payload);

  const historyActions = async () => {
    const { rows } = await getPool().query('SELECT action FROM audit_log ORDER BY id');
    return rows.map((r) => r.action);
  };
  const newAccount = (fields) => ({
    username: 'late',
    email: 'late@test.com',
    firstName: 'Late',
    lastName: 'Comer',
    sendSetupEmail: false,
    ...fields,
  });

  it('answers 404 for a new assignment', async () => {
    const response = await postDuringSubjectDeletion('/assignments', { subjectId: subject.id, name: 'Late' });

    expect(response).toEqual({ status: 404, body: { error: 'Subject not found' } });
    expect(await historyActions()).toEqual(['subject.deleted']);
  });

  it.each([
    ['a new group', '/groups', () => ({ assignmentId: assignment.id, name: 'Late' })],
    [
      'several new groups',
      '/groups/bulk',
      () => ({ assignmentId: assignment.id, groups: [{ name: 'Late 1' }, { name: 'Late 2' }] }),
    ],
  ])('answers 404 for %s', async (_name, url, payload) => {
    const response = await postDuringAssignmentDeletion(url, payload());

    expect(response).toEqual({ status: 404, body: { error: 'Assignment not found' } });
    expect(await historyActions()).toEqual(['assignment.deleted']);
  });

  it('answers 404 for a student who is added to the subject', async () => {
    await createUser({ username: 'joiner', email: 'joiner@test.com', role: 'user' });

    const response = await postDuringSubjectDeletion(`/subjects/${subject.id}/users`, { email: 'joiner@test.com' });

    expect(response).toEqual({ status: 404, body: { error: 'Subject not found' } });
    expect(await historyActions()).toEqual(['subject.deleted']);
  });

  it('adds nobody when one of the accounts is deleted', async () => {
    const leaver = await createUser({ username: 'leaver', email: 'leaver@test.com', role: 'user' });
    const other = await createUser({ username: 'other', email: 'other@test.com', role: 'user' });

    const response = await postDuringDeletion(
      'users',
      leaver.id,
      () => User.delete(leaver.id, AUDIT),
      `/subjects/${subject.id}/users`,
      { userIds: [other.id, leaver.id] }
    );

    expect(response).toEqual({ status: 400, body: { error: 'One or more users do not exist' } });
    expect(await Subject.isMember(subject.id, other.id)).toBe(false);
    expect(await historyActions()).toEqual(['user.deleted']);
  });

  const accountExists = async () => {
    const { rows } = await getPool().query(`SELECT 1 FROM users WHERE username = 'late'`);
    return rows.length === 1;
  };

  it('answers 404 for an import and says that the accounts were kept', async () => {
    const response = await postDuringSubjectDeletion('/users/import', {
      subjectId: subject.id,
      users: [{ username: 'late', email: 'late@test.com', firstName: 'Late' }],
    });

    expect(response).toEqual({
      status: 404,
      body: {
        error:
          'Import stopped while adding students to the subject: Subject not found. Accounts already created or updated were kept.',
      },
    });
    expect(await accountExists()).toBe(true);
  });

  // The account is saved before the subject is used, so an error would be wrong
  it.each([
    [
      'a student',
      () => ({ subjectIds: [subject.id] }),
      'User created but not added to one of the subjects: Subject not found',
    ],
    [
      'a subject manager',
      () => ({ role: 'subject_manager', managedSubjectIds: [subject.id] }),
      'User created but not set as a manager of the chosen subjects: Subject not found',
    ],
  ])('creates the account of %s and warns about the subject', async (_name, fields, warning) => {
    const response = await postDuringSubjectDeletion('/users', newAccount(fields()));

    expect(response).toEqual({ status: 201, body: expect.objectContaining({ warning }) });
    expect(await accountExists()).toBe(true);
  });
});

// The route finds the row, and the row is gone before the update, which then
// changes nothing. Without a check the answer is a success.
describe('Update while the row is deleted', () => {
  jest.setTimeout(60000);

  let user;

  beforeEach(async () => {
    user = await createUser({ username: 'leaver', email: 'leaver@test.com', role: 'user' });
  });

  it.each([
    [
      'a renamed subject',
      () => ({
        row: ['subjects', subject.id],
        remove: () => Subject.delete(subject.id, AUDIT),
        as: ['admin', 'AdminPass123!'],
        put: [`/subjects/${subject.id}`, { name: 'Renamed' }],
      }),
      'Subject not found',
    ],
    [
      'a renamed assignment',
      () => ({
        row: ['assignments', assignment.id],
        remove: () => Assignment.delete(assignment.id, AUDIT),
        as: ['admin', 'AdminPass123!'],
        put: [`/assignments/${assignment.id}`, { name: 'Renamed' }],
      }),
      'Assignment not found',
    ],
    [
      'a changed password',
      () => ({
        row: ['users', user.id],
        remove: () => User.delete(user.id, AUDIT),
        as: [user.username, user.password],
        put: [`/users/${user.id}/password`, { currentPassword: user.password, newPassword: 'NewPass123!' }],
      }),
      'User not found',
    ],
  ])('answers 404 for %s', async (_name, build, error) => {
    const { row, remove, as, put } = build();
    const headers = { authorization: `Bearer ${await loginAs(app, ...as)}` };
    const [table, id] = row;
    const [url, payload] = put;

    const [deletion, response] = await raceOnLock(
      `SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`,
      [id],
      [remove, () => app.inject({ method: 'PUT', url: `/api${url}`, headers, payload })]
    );

    expect(deletion.ok).toBe(true);
    expect({ status: response.value.statusCode, body: response.value.json() }).toEqual({
      status: 404,
      body: { error },
    });
  });
});

describe('Concurrent manager assignment', () => {
  jest.setTimeout(60000);

  // Without the subject lock both replacements change the set at once, and the
  // subject ends with managers nobody asked for.
  it('keeps only the last set when two replacements race', async () => {
    const a = await createUser({ username: 'am_a', email: 'am_a@test.com', role: 'subject_manager' });
    const b = await createUser({ username: 'am_b', email: 'am_b@test.com', role: 'subject_manager' });

    const results = await raceOnLock(
      'SELECT 1 FROM subjects WHERE id = $1 FOR UPDATE',
      [subject.id],
      [() => Subject.setManagers(subject.id, [a.id], AUDIT), () => Subject.setManagers(subject.id, [b.id], AUDIT)]
    );

    expect(results.every((r) => r.ok)).toBe(true);
    expect((await Subject.getManagers(subject.id)).map((m) => m.id)).toEqual([b.id]);
  });

  describe('when a role change races an update of the managers', () => {
    let manager;
    let userRoleId;

    beforeEach(async () => {
      manager = await createUser({ username: 'am_x', email: 'am_x@test.com', role: 'subject_manager' });
      const { rows } = await getPool().query(`SELECT id FROM roles WHERE name = 'user'`);
      userRoleId = rows[0].id;
    });

    const demote = () => User.update(manager.id, { roleId: userRoleId }, AUDIT);
    const writers = [
      ['the managers dialog', () => Subject.setManagers(subject.id, [manager.id], AUDIT)],
      ['account creation', () => Subject.addManagedSubjects(manager.id, [subject.id], AUDIT)],
    ];
    const race = (contenders) => raceOnLock('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [manager.id], contenders);

    it.each(writers)('refuses an update from %s when the role change commits first', async (_source, choose) => {
      const [demotion, update] = await race([demote, choose]);

      expect(demotion.ok).toBe(true);
      expect(update.ok).toBe(false);
      expect(update.err.statusCode).toBe(400);
      expect(await Subject.getManagers(subject.id)).toEqual([]);
    });

    it.each(writers)('clears a subject from %s when the update commits first', async (_source, choose) => {
      const [update, demotion] = await race([choose, demote]);

      expect(update.ok).toBe(true);
      expect(demotion.ok).toBe(true);
      expect(await Subject.getManagers(subject.id)).toEqual([]);
    });
  });

  // A bulk delete that locks users in storage order holds the second manager
  // while it waits for the first, and the replacement does the opposite.
  it('does not deadlock when a replacement races a bulk deletion of the same managers', async () => {
    // Stored in the opposite order to their ids, so the two orders differ.
    const lowId = '00000000-0000-4000-8000-000000000001';
    const highId = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
    const ids = [highId, lowId];
    for (const id of ids) {
      const name = `am_${id.slice(0, 4)}`;
      const { id: generatedId } = await createUser({
        username: name,
        email: `${name}@test.com`,
        role: 'subject_manager',
      });
      await getPool().query('UPDATE users SET id = $1 WHERE id = $2', [id, generatedId]);
    }

    const results = await raceOnLock(
      'SELECT 1 FROM users WHERE id = $1 FOR UPDATE',
      [lowId],
      [() => Subject.setManagers(subject.id, ids, AUDIT), () => User.deleteMany(ids, AUDIT)]
    );

    expect(results).toEqual([expect.objectContaining({ ok: true }), expect.objectContaining({ ok: true })]);
    const { rows } = await getPool().query('SELECT 1 FROM users WHERE id = ANY($1)', [ids]);
    expect(rows).toHaveLength(0);
  });
});

describe('Concurrent password links', () => {
  jest.setTimeout(60000);

  let user;

  beforeEach(async () => {
    user = await createUser({ username: 'linkuser', email: 'linkuser@test.com', role: 'user' });
  });

  const raceOnUser = (contenders) => raceOnLock('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [user.id], contenders);

  it('leaves one valid link when two are requested at once', async () => {
    const results = await raceOnUser([
      () => PasswordResetToken.create(user.id, 'reset', 1),
      () => PasswordResetToken.create(user.id, 'reset', 1),
    ]);

    expect(results.every((r) => r.ok)).toBe(true);
    const { rows } = await getPool().query('SELECT id FROM password_reset_tokens WHERE user_id = $1', [user.id]);
    expect(rows).toEqual([{ id: results[1].value.id }]);
  });

  // Deletion holds the user when it cascades to the token. A redeem that
  // locked the token before the user would deadlock here.
  it('does not deadlock when a link is used while its account is deleted', async () => {
    const { token } = await PasswordResetToken.create(user.id, 'reset', 1);

    const [deletion, redemption] = await raceOnUser([
      () => User.deleteMany([user.id], AUDIT),
      () => PasswordResetToken.redeem(token, 'new-hash'),
    ]);

    expect(deletion.ok).toBe(true);
    expect(redemption).toEqual({ ok: true, value: null });
  });
});

describe('Concurrent administrative changes', () => {
  jest.setTimeout(60000);

  let ids;
  let userRoleId;

  // The seeded admin is shared by every test file, so it must not be a target;
  // disabling it leaves exactly two enabled admins.
  beforeEach(async () => {
    const first = await createUser({ username: 'admin_a', email: 'admin_a@test.com', role: 'admin' });
    const second = await createUser({ username: 'admin_b', email: 'admin_b@test.com', role: 'admin' });
    ids = [first.id, second.id];
    const { rows } = await getPool().query(`SELECT id FROM roles WHERE name = 'user'`);
    userRoleId = rows[0].id;
    await getPool().query(`UPDATE users SET enabled = false WHERE username = 'admin'`);
  });

  afterEach(async () => {
    await getPool().query(`UPDATE users SET enabled = true WHERE username = 'admin'`);
  });

  const remove = (id) => User.deleteMany([id], AUDIT);
  const disable = (id) => User.update(id, { enabled: false }, AUDIT);
  const demote = (id) => User.update(id, { roleId: userRoleId }, AUDIT);

  // Hold both admin rows, not the advisory lock: without the advisory lock each
  // change counts the other admin as a survivor before it blocks.
  it.each([
    ['two deletions', remove, remove],
    ['two disables', disable, disable],
    ['two demotions', demote, demote],
    ['a disable and a deletion', disable, remove],
  ])('never removes the last enabled admin when %s race', async (_case, changeFirst, changeSecond) => {
    const results = await raceOnLock(
      'SELECT 1 FROM users WHERE id = ANY($1) FOR UPDATE',
      [ids],
      [() => changeFirst(ids[0]), () => changeSecond(ids[1])]
    );

    expect(results.map((r) => r.ok)).toEqual([true, false]);
    expect(results[1].err.statusCode).toBe(400);

    const { rows } = await getPool().query(
      `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
       WHERE r.name = 'admin' AND u.enabled = true`
    );
    expect(rows).toEqual([{ id: ids[1] }]);
  });
});
