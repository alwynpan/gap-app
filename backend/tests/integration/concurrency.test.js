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
  getPool,
} = require('./helpers/db');

const UserGroup = require('../../src/models/UserGroup');
const Assignment = require('../../src/models/Assignment');
const Subject = require('../../src/models/Subject');
const User = require('../../src/models/User');
const PasswordResetToken = require('../../src/models/PasswordResetToken');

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
      [() => UserGroup.assignUserToGroup(a.id, group.id), () => UserGroup.assignUserToGroup(b.id, group.id)]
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
      users.map((u) => () => UserGroup.assignUserToGroup(u.id, group.id))
    );

    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(await seatsTaken(group.id)).toBe(2);
  });

  describe.each([
    ['a suspension', (subjectId, userId) => Subject.setMemberEnabled(subjectId, userId, false)],
    ['a removal', (subjectId, userId) => Subject.removeUser(subjectId, userId, { regularUsersOnly: true })],
  ])('when a placement races %s of the same member', (_name, endMembership) => {
    let group;
    let victim;

    beforeEach(async () => {
      group = await createGroup({ assignmentId: assignment.id, name: 'SuspendRace', maxMembers: 5 });
      victim = await createUser({ username: 'victim', email: 'victim@test.com', role: 'user' });
      await addUserToSubject(victim.id, subject.id);
    });

    const place = () => UserGroup.assignUserToGroup(victim.id, group.id);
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

    const place = () => UserGroup.assignUserToGroup(student.id, group.id);
    const promote = () => User.update(student.id, { roleId: managerRoleId });
    const suspendAsManager = () => Subject.setMemberEnabled(subject.id, student.id, false, { regularUsersOnly: true });
    const removeAsManager = () => Subject.removeUser(subject.id, student.id, { regularUsersOnly: true });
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
      [() => Assignment.delete(assignment.id), () => UserGroup.assignUserToGroup(u.id, group.id)]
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

describe('Concurrent manager assignment', () => {
  jest.setTimeout(60000);

  // Without the subject lock both replacements delete first, then both
  // insert, and the subject ends with managers nobody asked for.
  it('keeps only the last set when two replacements race', async () => {
    const a = await createUser({ username: 'am_a', email: 'am_a@test.com', role: 'subject_manager' });
    const b = await createUser({ username: 'am_b', email: 'am_b@test.com', role: 'subject_manager' });

    const results = await raceOnLock(
      'SELECT 1 FROM subjects WHERE id = $1 FOR UPDATE',
      [subject.id],
      [() => Subject.setManagers(subject.id, [a.id]), () => Subject.setManagers(subject.id, [b.id])]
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

    const demote = () => User.update(manager.id, { roleId: userRoleId });
    const writers = [
      ['the managers dialog', () => Subject.setManagers(subject.id, [manager.id])],
      ['account creation', () => Subject.addManagedSubjects(manager.id, [subject.id])],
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
      [() => Subject.setManagers(subject.id, ids), () => User.deleteMany(ids)]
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
      () => User.deleteMany([user.id]),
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

  const remove = (id) => User.deleteMany([id]);
  const disable = (id) => User.update(id, { enabled: false });
  const demote = (id) => User.update(id, { roleId: userRoleId });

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
