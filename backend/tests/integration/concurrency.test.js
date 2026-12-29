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

  describe('when a placement races a suspension of the same member', () => {
    let group;
    let victim;

    beforeEach(async () => {
      group = await createGroup({ assignmentId: assignment.id, name: 'SuspendRace', maxMembers: 5 });
      victim = await createUser({ username: 'victim', email: 'victim@test.com', role: 'user' });
      await addUserToSubject(victim.id, subject.id);
    });

    const place = () => UserGroup.assignUserToGroup(victim.id, group.id);
    const suspend = () => Subject.setMemberEnabled(subject.id, victim.id, false);
    const race = (contenders) =>
      raceOnLock(
        'SELECT 1 FROM user_subjects WHERE user_id = $1 AND subject_id = $2 FOR UPDATE',
        [victim.id, subject.id],
        contenders
      );
    const expectSuspendedWithoutSeat = async () => {
      expect(await Subject.isMember(subject.id, victim.id)).toBe(false);
      expect(await seatsTaken(group.id)).toBe(0);
    };

    it('refuses the placement when the suspension commits first', async () => {
      const [suspension, placement] = await race([suspend, place]);

      expect(suspension).toEqual({ ok: true, value: true });
      expect(placement.ok).toBe(false);
      expect(placement.err.statusCode).toBe(403);
      await expectSuspendedWithoutSeat();
    });

    it('removes the new seat when the placement commits first', async () => {
      const [placement, suspension] = await race([place, suspend]);

      expect(placement.ok).toBe(true);
      expect(suspension).toEqual({ ok: true, value: true });
      await expectSuspendedWithoutSeat();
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

describe('Concurrent administrative deletion', () => {
  jest.setTimeout(60000);

  // The advisory lock must serialize the survivor count with the delete, or
  // both transactions see one other admin surviving and both proceed.
  it('never removes the last enabled admin when two deletions race', async () => {
    const pool = getPool();
    const first = await createUser({ username: 'admin_a', email: 'admin_a@test.com', role: 'admin' });
    const second = await createUser({ username: 'admin_b', email: 'admin_b@test.com', role: 'admin' });
    const ids = [first.id, second.id];

    // The seeded admin is shared by every test file, so it must not be a
    // deletion target; disabling it leaves exactly two enabled admins.
    await pool.query(`UPDATE users SET enabled = false WHERE username = 'admin'`);
    try {
      // Hold both admin rows, not the advisory lock: without the advisory lock
      // each deletion counts the other admin as a survivor before it blocks.
      const results = await raceOnLock(
        'SELECT 1 FROM users WHERE id = ANY($1) FOR UPDATE',
        [ids],
        ids.map((id) => () => User.deleteMany([id]))
      );

      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.find((r) => !r.ok).err.statusCode).toBe(400);

      const { rows } = await pool.query(
        `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
         WHERE r.name = 'admin' AND u.enabled = true`
      );
      expect(rows).toHaveLength(1);
    } finally {
      await pool.query(`UPDATE users SET enabled = true WHERE username = 'admin'`);
    }
  });
});
