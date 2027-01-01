const pool = require('../db/pool');
const { withTransaction } = require('../db/transaction');
const AuditLog = require('./AuditLog');
const Role = require('./Role');

const { ACTIONS } = AuditLog;

/** Locks the role, so a promotion cannot commit between this check and the change. */
async function assertNotStaff(client, userId, message) {
  const roleName = await Role.lockUserRole(client, userId);
  if (roleName !== null && roleName !== 'user') {
    const err = new Error(message);
    err.statusCode = 403;
    throw err;
  }
}

/** Hold off a deletion of the subjects. One may be gone since the caller checked it. */
async function lockSubjects(client, subjectIds) {
  const ids = [...new Set(subjectIds)];
  const { rows } = await client.query('SELECT 1 FROM subjects WHERE id = ANY($1) ORDER BY id FOR KEY SHARE', [ids]);
  if (rows.length !== ids.length) {
    throw Object.assign(new Error('Subject not found'), { statusCode: 404 });
  }
}

/** Hold off a deletion of the accounts. One may be gone since the caller checked it. */
async function lockUsers(client, userIds) {
  const ids = [...new Set(userIds)];
  const { rows } = await client.query('SELECT 1 FROM users WHERE id = ANY($1) ORDER BY id FOR KEY SHARE', [ids]);
  if (rows.length !== ids.length) {
    throw Object.assign(new Error('One or more users do not exist'), { statusCode: 400 });
  }
}

/**
 * Lock the users and check that each one is a subject manager. Call it before
 * touching the manager rows, which is the order a user deletion takes.
 */
async function lockSubjectManagers(client, userIds) {
  // FOR SHARE also holds off a role change; the role needs its own statement
  // to see one that committed during the wait.
  await client.query('SELECT 1 FROM users WHERE id = ANY($1) ORDER BY id FOR SHARE', [userIds]);
  const { rows: users } = await client.query(
    'SELECT r.name AS role_name FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = ANY($1)',
    [userIds]
  );
  if (users.length !== userIds.length) {
    throw Object.assign(new Error('One or more users do not exist'), { statusCode: 400 });
  }
  if (users.some((u) => u.role_name !== 'subject_manager')) {
    throw Object.assign(new Error('All managers must have the subject manager role'), { statusCode: 400 });
  }
}

/** Take a member out of every group in the subject. Returns the history entries. */
async function removeFromSubjectGroups(client, subjectId, userId, cause) {
  const { rows } = await client.query(
    `DELETE FROM user_groups ug
     USING assignments a
     WHERE ug.assignment_id = a.id AND a.subject_id = $1 AND ug.user_id = $2
     RETURNING ug.group_id`,
    [subjectId, userId]
  );
  return rows.map((r) => ({
    action: ACTIONS.GROUP_MEMBER_REMOVED,
    userId,
    groupId: r.group_id,
    details: { cause },
  }));
}

// member_count counts active participants only, matching isMember's rule that a
// suspended membership is not a membership; roster_count includes suspended rows.
class Subject {
  static async findAll() {
    const result = await pool.query(
      `SELECT s.*,
              (SELECT COUNT(*) FROM assignments WHERE subject_id = s.id)::int AS assignment_count,
              (SELECT COUNT(*) FROM user_subjects WHERE subject_id = s.id AND enabled = true)::int AS member_count,
              (SELECT COUNT(*) FROM user_subjects WHERE subject_id = s.id)::int AS roster_count
       FROM subjects s ORDER BY s.name`
    );
    return result.rows;
  }

  static async findById(id) {
    const result = await pool.query(
      `SELECT s.*,
              (SELECT COUNT(*) FROM assignments WHERE subject_id = s.id)::int AS assignment_count,
              (SELECT COUNT(*) FROM user_subjects WHERE subject_id = s.id AND enabled = true)::int AS member_count,
              (SELECT COUNT(*) FROM user_subjects WHERE subject_id = s.id)::int AS roster_count
       FROM subjects s WHERE s.id = $1`,
      [id]
    );
    return result.rows[0] || null;
  }

  static async findByName(name) {
    const result = await pool.query('SELECT * FROM subjects WHERE LOWER(name) = LOWER($1)', [name]);
    return result.rows[0] || null;
  }

  /** @param {import('./AuditLog').Audit} audit */
  static create(name, audit) {
    return withTransaction(async (client) => {
      const { rows } = await client.query('INSERT INTO subjects (name) VALUES ($1) RETURNING *', [name]);
      await AuditLog.record(client, audit, [{ action: ACTIONS.SUBJECT_CREATED, subjectId: rows[0].id }]);
      return rows[0];
    });
  }

  /** @param {import('./AuditLog').Audit} audit */
  static update(id, updates, audit) {
    const fieldMap = {
      name: 'name',
    };

    const setClauses = [];
    const values = [];
    let paramIndex = 1;

    for (const [jsKey, dbCol] of Object.entries(fieldMap)) {
      // eslint-disable-next-line security/detect-object-injection
      if (updates[jsKey] !== undefined) {
        setClauses.push(`${dbCol} = $${paramIndex}`);
        // eslint-disable-next-line security/detect-object-injection
        values.push(updates[jsKey]);
        paramIndex++;
      }
    }

    if (setClauses.length === 0) {
      return this.findById(id);
    }

    setClauses.push('updated_at = CURRENT_TIMESTAMP');
    values.push(id);

    return withTransaction(async (client) => {
      const before = await client.query('SELECT name FROM subjects WHERE id = $1 FOR UPDATE', [id]);
      const result = await client.query(
        `UPDATE subjects SET ${setClauses.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
        values
      );
      const previousName = before.rows[0]?.name;
      const renamed = result.rows[0]?.name !== previousName;
      await AuditLog.record(
        client,
        audit,
        renamed ? [{ action: ACTIONS.SUBJECT_RENAMED, subjectId: id, details: { previousName } }] : []
      );
      return result.rows[0];
    });
  }

  /** @param {import('./AuditLog').Audit} audit */
  static delete(id, audit) {
    return withTransaction(async (client) => {
      const locked = await client.query('SELECT 1 FROM subjects WHERE id = $1 FOR UPDATE', [id]);
      if (locked.rows.length === 0) {
        return undefined;
      }
      // Counted from the rows this transaction locks or deletes itself: a plain
      // count can include a row that someone else is deleting at the same time.
      const assignments = await client.query(
        'SELECT id FROM assignments WHERE subject_id = $1 ORDER BY id FOR UPDATE',
        [id]
      );
      const assignmentIds = assignments.rows.map((a) => a.id);
      const members = await client.query('DELETE FROM user_subjects WHERE subject_id = $1', [id]);
      const groups = await client.query('SELECT 1 FROM groups WHERE assignment_id = ANY($1) ORDER BY id FOR UPDATE', [
        assignmentIds,
      ]);
      const groupMembers = await client.query('DELETE FROM user_groups WHERE assignment_id = ANY($1)', [assignmentIds]);
      const managers = await client.query('DELETE FROM subject_managers WHERE subject_id = $1', [id]);
      const details = {
        assignments: assignments.rowCount,
        groups: groups.rowCount,
        members: members.rowCount,
        managers: managers.rowCount,
        groupMembers: groupMembers.rowCount,
      };
      await AuditLog.record(client, audit, [{ action: ACTIONS.SUBJECT_DELETED, subjectId: id, details }]);
      const result = await client.query('DELETE FROM subjects WHERE id = $1 RETURNING *', [id]);
      return result.rows[0];
    });
  }

  /**
   * Subjects the user is enrolled in. By default only enabled (non-suspended)
   * memberships are returned; includeDisabled returns every membership, each
   * row tagged with membership_enabled.
   */
  static async findForUser(userId, { includeDisabled = false } = {}) {
    const result = await pool.query(
      includeDisabled
        ? `SELECT s.*, us.enabled AS membership_enabled
           FROM subjects s
           JOIN user_subjects us ON us.subject_id = s.id
           WHERE us.user_id = $1
           ORDER BY s.name`
        : `SELECT s.*
           FROM subjects s
           JOIN user_subjects us ON us.subject_id = s.id
           WHERE us.user_id = $1 AND us.enabled = true
           ORDER BY s.name`,
      [userId]
    );
    return result.rows;
  }

  /** Subject rows (all memberships, tagged) for a batch of users, each row tagged with user_id. */
  static async findForUsers(userIds) {
    if (!userIds || userIds.length === 0) {
      return [];
    }
    const result = await pool.query(
      `SELECT us.user_id, s.id, s.name, us.enabled AS membership_enabled
       FROM subjects s
       JOIN user_subjects us ON us.subject_id = s.id
       WHERE us.user_id = ANY($1)
       ORDER BY s.name`,
      [userIds]
    );
    return result.rows;
  }

  static async getMembers(subjectId) {
    const result = await pool.query(
      `SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.student_id,
              u.enabled, u.status, r.name as role_name, us.enabled AS membership_enabled
       FROM users u
       JOIN user_subjects us ON us.user_id = u.id
       LEFT JOIN roles r ON u.role_id = r.id
       WHERE us.subject_id = $1
       ORDER BY u.username`,
      [subjectId]
    );
    return result.rows;
  }

  /**
   * Enrol multiple users in the subject. Already-enrolled users are left alone —
   * a suspended membership is NOT silently re-enabled, because re-enabling is a
   * deliberate staff action.
   *
   * Returns a breakdown rather than a bare count so callers can say what actually
   * happened: "added 1" and "1 was already there but suspended" are very
   * different outcomes that both used to report as success.
   *
   * @param {string} subjectId
   * @param {string[]} userIds
   * @param {import('./AuditLog').Audit} audit
   * @returns {Promise<{added: number, alreadyEnrolled: number, suspended: number}>}
   * @throws {Error} statusCode 404 when the subject is gone, 400 when a user is gone.
   */
  static async addUsers(subjectId, userIds, audit) {
    if (!userIds || userIds.length === 0) {
      return { added: 0, alreadyEnrolled: 0, suspended: 0 };
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockSubjects(client, [subjectId]);
      await lockUsers(client, userIds);

      const inserted = await client.query(
        `INSERT INTO user_subjects (subject_id, user_id)
         SELECT $1, DISTINCT_IDS.user_id FROM (SELECT DISTINCT unnest($2::uuid[]) AS user_id) AS DISTINCT_IDS
         ON CONFLICT (user_id, subject_id) DO NOTHING
         RETURNING user_id`,
        [subjectId, userIds]
      );
      const addedIds = new Set(inserted.rows.map((r) => r.user_id));

      // Classified by a LATER statement, which gets a fresh READ COMMITTED
      // snapshot. Doing it in the same statement as the insert would miss a row
      // another transaction committed after this one's snapshot was taken, and
      // report a conflicting id as neither added nor already-enrolled.
      const classified = await client.query(
        `SELECT us.user_id, us.enabled
         FROM user_subjects us
         WHERE us.subject_id = $1 AND us.user_id = ANY($2::uuid[])`,
        [subjectId, userIds]
      );
      await AuditLog.record(
        client,
        audit,
        inserted.rows.map((r) => ({ action: ACTIONS.MEMBER_ADDED, userId: r.user_id, subjectId }))
      );

      await client.query('COMMIT');

      let alreadyEnrolled = 0;
      let suspended = 0;
      for (const row of classified.rows) {
        if (addedIds.has(row.user_id)) {
          continue;
        }
        if (row.enabled) {
          alreadyEnrolled++;
        } else {
          suspended++;
        }
      }
      return { added: addedIds.size, alreadyEnrolled, suspended };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Remove a user from the subject AND from any group memberships within the
   * subject's assignments, in a single transaction (prevents orphaned
   * user_groups rows for a subject the user no longer belongs to).
   *
   * @param {{ regularUsersOnly?: boolean }} options - refuse staff, for subject-manager callers.
   * @param {import('./AuditLog').Audit} audit
   * @returns {Promise<boolean>} true if a subject membership was removed.
   */
  static async removeUser(subjectId, userId, { regularUsersOnly = false } = {}, audit) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (regularUsersOnly) {
        await assertNotStaff(client, userId, 'Only admins can remove staff members');
      }

      // Lock the membership row before the cleanup — the same order UserGroup.assignUserToGroup
      // uses — so a concurrent placement cannot slip a group row in after the
      // cleanup below and outlive the membership.
      await client.query('SELECT 1 FROM user_subjects WHERE subject_id = $1 AND user_id = $2 FOR UPDATE', [
        subjectId,
        userId,
      ]);

      const leftGroups = await removeFromSubjectGroups(client, subjectId, userId, ACTIONS.MEMBER_REMOVED);

      const result = await client.query('DELETE FROM user_subjects WHERE subject_id = $1 AND user_id = $2', [
        subjectId,
        userId,
      ]);
      const removed = result.rowCount > 0 ? [{ action: ACTIONS.MEMBER_REMOVED, userId, subjectId }] : [];
      await AuditLog.record(client, audit, [...removed, ...leftGroups]);

      await client.query('COMMIT');
      return result.rowCount > 0;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Enable or suspend a user's membership in the subject. Suspension also
   * removes the user's group memberships within the subject's assignments,
   * in a single transaction (mirrors removeUser).
   *
   * @param {{regularUsersOnly?: boolean}} [options] true for subject managers,
   *   who may not suspend or re-enable staff.
   * @param {import('./AuditLog').Audit} audit
   * @returns {Promise<boolean>} true if a membership row was updated.
   * @throws {Error} statusCode 403 when regularUsersOnly is set and the target is staff.
   */
  static async setMemberEnabled(subjectId, userId, enabled, { regularUsersOnly = false } = {}, audit) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (regularUsersOnly) {
        await assertNotStaff(client, userId, 'Only admins can suspend or enable staff members');
      }

      // Same lock order as removeUser and UserGroup.assignUserToGroup, so a
      // placement racing a suspension cannot leave the suspended member holding
      // a group in this subject.
      const before = await client.query(
        'SELECT enabled FROM user_subjects WHERE subject_id = $1 AND user_id = $2 FOR UPDATE',
        [subjectId, userId]
      );
      // The user may be added right after this check, so the update must not run
      if (before.rows.length === 0) {
        await client.query('COMMIT');
        return false;
      }

      const leftGroups =
        enabled === false ? await removeFromSubjectGroups(client, subjectId, userId, ACTIONS.MEMBER_SUSPENDED) : [];

      await client.query('UPDATE user_subjects SET enabled = $3 WHERE subject_id = $1 AND user_id = $2', [
        subjectId,
        userId,
        enabled,
      ]);
      const changed = before.rows[0].enabled !== enabled;
      const action = enabled ? ACTIONS.MEMBER_ENABLED : ACTIONS.MEMBER_SUSPENDED;
      await AuditLog.record(client, audit, [...(changed ? [{ action, userId, subjectId }] : []), ...leftGroups]);

      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Suspended memberships do not count — a suspended user is not a member. */
  static async isMember(subjectId, userId) {
    const result = await pool.query(
      'SELECT 1 FROM user_subjects WHERE subject_id = $1 AND user_id = $2 AND enabled = true',
      [subjectId, userId]
    );
    return result.rows.length > 0;
  }

  /** Subjects the user manages. */
  static async findManagedBy(userId) {
    const result = await pool.query(
      `SELECT s.id, s.name
       FROM subjects s
       JOIN subject_managers sm ON sm.subject_id = s.id
       WHERE sm.user_id = $1
       ORDER BY s.name`,
      [userId]
    );
    return result.rows;
  }

  static async isManager(subjectId, userId) {
    const result = await pool.query('SELECT 1 FROM subject_managers WHERE subject_id = $1 AND user_id = $2', [
      subjectId,
      userId,
    ]);
    return result.rows.length > 0;
  }

  static async getManagers(subjectId) {
    const result = await pool.query(
      `SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.enabled, u.status
       FROM users u
       JOIN subject_managers sm ON sm.user_id = u.id
       WHERE sm.subject_id = $1
       ORDER BY u.username`,
      [subjectId]
    );
    return result.rows;
  }

  /**
   * Replace the full manager set for a subject in a single transaction.
   *
   * @param {string} subjectId
   * @param {string[]} userIds Empty array clears all managers.
   * @param {import('./AuditLog').Audit} audit
   * @throws {Error} statusCode 404 when the subject is gone, 400 when a user does
   *   not exist or is not a subject manager.
   */
  static async setManagers(subjectId, userIds, audit) {
    const ids = [...new Set(userIds)];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Without this lock two replacements can both change the set at once,
      // which leaves the union of both sets.
      const subject = await client.query('SELECT 1 FROM subjects WHERE id = $1 FOR UPDATE', [subjectId]);
      if (subject.rows.length === 0) {
        throw Object.assign(new Error('Subject not found'), { statusCode: 404 });
      }

      await lockSubjectManagers(client, ids);

      const removed = await client.query(
        'DELETE FROM subject_managers WHERE subject_id = $1 AND user_id <> ALL($2::uuid[]) RETURNING user_id',
        [subjectId, ids]
      );
      const added = await client.query(
        `INSERT INTO subject_managers (subject_id, user_id)
         SELECT $1, unnest($2::uuid[])
         ON CONFLICT (user_id, subject_id) DO NOTHING
         RETURNING user_id`,
        [subjectId, ids]
      );
      await AuditLog.record(client, audit, [
        ...removed.rows.map((r) => ({ action: ACTIONS.MANAGER_REMOVED, userId: r.user_id, subjectId })),
        ...added.rows.map((r) => ({ action: ACTIONS.MANAGER_ADDED, userId: r.user_id, subjectId })),
      ]);

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Add one user as manager of multiple subjects; existing rows are skipped.
   *
   * @param {string} userId
   * @param {string[]} subjectIds
   * @param {import('./AuditLog').Audit} audit
   * @returns {Promise<number>} Number of manager rows actually inserted.
   * @throws {Error} statusCode 404 when a subject is gone, 400 when the user is
   *   gone or is not a subject manager.
   */
  static async addManagedSubjects(userId, subjectIds, audit) {
    if (!subjectIds || subjectIds.length === 0) {
      return 0;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Same order as setManagers: subjects, users, then manager rows.
      await lockSubjects(client, subjectIds);
      await lockSubjectManagers(client, [userId]);
      const result = await client.query(
        `INSERT INTO subject_managers (user_id, subject_id)
         SELECT $1, id FROM unnest($2::uuid[]) AS id ORDER BY id
         ON CONFLICT (user_id, subject_id) DO NOTHING
         RETURNING subject_id`,
        [userId, subjectIds]
      );
      await AuditLog.record(
        client,
        audit,
        result.rows.map((r) => ({ action: ACTIONS.MANAGER_ADDED, userId, subjectId: r.subject_id }))
      );
      await client.query('COMMIT');
      return result.rowCount;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * The subset of userIds enrolled in a subject this manager manages. Suspended
   * memberships still count, so staff can administer members they have suspended.
   *
   * @returns {Promise<Set<string>>}
   */
  static async filterUsersManagedBy(managerId, userIds) {
    if (!userIds || userIds.length === 0) {
      return new Set();
    }
    const result = await pool.query(
      `SELECT DISTINCT us.user_id
       FROM subject_managers sm
       JOIN user_subjects us ON us.subject_id = sm.subject_id
       WHERE sm.user_id = $1 AND us.user_id = ANY($2)`,
      [managerId, userIds]
    );
    return new Set(result.rows.map((r) => r.user_id));
  }
}

module.exports = Subject;
