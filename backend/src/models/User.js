const pool = require('../db/pool');
const bcrypt = require('bcryptjs');
const { withTransaction } = require('../db/transaction');
const AuditLog = require('./AuditLog');

const { ACTIONS } = AuditLog;

function normalizeBcryptRounds(value) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isInteger(parsed) && parsed >= 4 && parsed <= 31) {
    return parsed;
  }
  return 12;
}

const BCRYPT_ROUNDS = normalizeBcryptRounds(process.env.BCRYPT_ROUNDS || '12');

// Arbitrary fixed key so every transaction that can remove an enabled admin
// serializes on one lock.
const ADMIN_INVARIANT_LOCK = 848223001;

const UPDATABLE_FIELDS = {
  username: 'username',
  email: 'email',
  firstName: 'first_name',
  lastName: 'last_name',
  studentId: 'student_id',
  roleId: 'role_id',
  enabled: 'enabled',
  status: 'status',
};

async function assertEnabledAdminRemains(client) {
  const { rows } = await client.query(
    `SELECT COUNT(*)::int AS n
     FROM users u JOIN roles r ON r.id = u.role_id
     WHERE r.name = 'admin' AND u.enabled = true`
  );
  if (rows[0].n === 0) {
    const err = new Error('Cannot disable or demote the last enabled admin account');
    err.statusCode = 400;
    throw err;
  }
}

/** Remove the access that does not fit the new role. Returns the history entries. */
async function clearAccessForRole(client, userId, roleId) {
  const { rows: groups } = await client.query(
    `DELETE FROM user_groups
     WHERE user_id = $1 AND EXISTS (SELECT 1 FROM roles WHERE id = $2 AND name <> 'user')
     RETURNING group_id`,
    [userId, roleId]
  );
  // Promoting someone again later must not bring old access back
  const { rows: subjects } = await client.query(
    `DELETE FROM subject_managers
     WHERE user_id = $1 AND EXISTS (SELECT 1 FROM roles WHERE id = $2 AND name <> 'subject_manager')
     RETURNING subject_id`,
    [userId, roleId]
  );
  const details = { cause: ACTIONS.USER_UPDATED };
  return [
    ...groups.map((r) => ({ action: ACTIONS.GROUP_MEMBER_REMOVED, userId, groupId: r.group_id, details })),
    ...subjects.map((r) => ({ action: ACTIONS.MANAGER_REMOVED, userId, subjectId: r.subject_id, details })),
  ];
}

/** Remove accounts that are about to be deleted from everything. Returns the history entries. */
async function removeAllAccess(client, ids) {
  const { rows: subjects } = await client.query(
    'DELETE FROM user_subjects WHERE user_id = ANY($1) RETURNING user_id, subject_id',
    [ids]
  );
  const { rows: groups } = await client.query(
    'DELETE FROM user_groups WHERE user_id = ANY($1) RETURNING user_id, group_id',
    [ids]
  );
  const { rows: managed } = await client.query(
    'DELETE FROM subject_managers WHERE user_id = ANY($1) RETURNING user_id, subject_id',
    [ids]
  );
  const details = { cause: ACTIONS.USER_DELETED };
  const ofSubject = (action) => (r) => ({ action, userId: r.user_id, subjectId: r.subject_id, details });
  return [
    ...subjects.map(ofSubject(ACTIONS.MEMBER_REMOVED)),
    ...groups.map((r) => ({
      action: ACTIONS.GROUP_MEMBER_REMOVED,
      userId: r.user_id,
      groupId: r.group_id,
      details,
    })),
    ...managed.map(ofSubject(ACTIONS.MANAGER_REMOVED)),
  ];
}

/**
 * The history entry for an update, or none when every value stayed the same. It
 * names the changed fields; only the role and the enabled flag, which are not
 * personal data, keep their values.
 */
async function describeUpdate(client, before, after) {
  const changed = Object.entries(UPDATABLE_FIELDS)
    // eslint-disable-next-line security/detect-object-injection
    .filter(([, dbCol]) => before[dbCol] !== after[dbCol])
    .map(([jsKey]) => jsKey);
  if (changed.length === 0) {
    return [];
  }
  const details = { fields: changed.map((field) => (field === 'roleId' ? 'role' : field)) };
  if (changed.includes('roleId')) {
    const { rows } = await client.query('SELECT id, name FROM roles WHERE id = ANY($1)', [
      [before.role_id, after.role_id],
    ]);
    const nameOf = (id) => rows.find((r) => r.id === id)?.name ?? null;
    details.role = { from: nameOf(before.role_id), to: nameOf(after.role_id) };
  }
  if (changed.includes('enabled')) {
    details.enabled = after.enabled;
  }
  return [{ action: ACTIONS.USER_UPDATED, userId: after.id, details }];
}

class User {
  static async findAll(filters = {}) {
    const conditions = [];
    const values = [];
    let idx = 1;

    if (filters.role) {
      conditions.push(`r.name = $${idx++}`);
      values.push(filters.role);
    }
    if (filters.status) {
      conditions.push(`u.status = $${idx++}`);
      values.push(filters.status);
    }
    if (filters.subjectId) {
      conditions.push(`EXISTS (SELECT 1 FROM user_subjects us WHERE us.user_id = u.id AND us.subject_id = $${idx++})`);
      values.push(filters.subjectId);
    }
    if (filters.assignmentId) {
      // Enrolled in the assignment's subject
      conditions.push(
        `EXISTS (SELECT 1 FROM user_subjects us
                 JOIN assignments a ON a.subject_id = us.subject_id
                 WHERE us.user_id = u.id AND a.id = $${idx++})`
      );
      values.push(filters.assignmentId);
    }
    if (filters.assignmentId && filters.groupId === 'none') {
      conditions.push(
        `NOT EXISTS (SELECT 1 FROM user_groups ug WHERE ug.user_id = u.id AND ug.assignment_id = $${idx++})`
      );
      values.push(filters.assignmentId);
    } else if (filters.groupId && filters.groupId !== 'none') {
      let groupCondition = `ug.group_id = $${idx++}`;
      values.push(filters.groupId);
      if (filters.assignmentId) {
        groupCondition += ` AND ug.assignment_id = $${idx++}`;
        values.push(filters.assignmentId);
      }
      conditions.push(`EXISTS (SELECT 1 FROM user_groups ug WHERE ug.user_id = u.id AND ${groupCondition})`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
      `SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.student_id,
              u.enabled, u.status, u.created_at,
              u.role_id, r.name as role_name
       FROM users u
       LEFT JOIN roles r ON u.role_id = r.id
       ${where}
       ORDER BY u.username`,
      values
    );
    return result.rows;
  }

  static async findByIds(ids) {
    if (!ids || ids.length === 0) {
      return [];
    }
    const result = await pool.query(
      `SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.student_id,
              u.enabled, u.status, u.created_at,
              u.role_id, r.name as role_name
       FROM users u
       LEFT JOIN roles r ON u.role_id = r.id
       WHERE u.id = ANY($1)`,
      [ids]
    );
    return result.rows;
  }

  static async findById(id) {
    const result = await pool.query(
      `SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.student_id,
              u.enabled, u.status, u.created_at,
              u.role_id, r.name as role_name
       FROM users u
       LEFT JOIN roles r ON u.role_id = r.id
       WHERE u.id = $1`,
      [id]
    );
    return result.rows[0] || null;
  }

  static async findByUsername(username) {
    const result = await pool.query(
      `SELECT u.id, u.username, u.email, u.password_hash, u.first_name, u.last_name,
              u.student_id, u.enabled, u.status,
              u.role_id, r.name as role_name
       FROM users u
       LEFT JOIN roles r ON u.role_id = r.id
       WHERE LOWER(u.username) = LOWER($1)`,
      [username]
    );
    return result.rows[0] || null;
  }

  static async findByEmail(email) {
    const result = await pool.query(
      `SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.student_id,
              u.enabled, u.status, u.created_at, u.updated_at,
              u.role_id, r.name as role_name
       FROM users u
       LEFT JOIN roles r ON u.role_id = r.id
       WHERE LOWER(u.email) = LOWER($1)`,
      [email]
    );
    return result.rows[0] || null;
  }

  static async findByStudentId(studentId) {
    const result = await pool.query(
      `SELECT id, username, email, first_name, last_name, student_id, enabled, status, created_at, updated_at, role_id
       FROM users WHERE student_id = $1`,
      [studentId]
    );
    return result.rows[0] || null;
  }

  static async findByEmails(emails) {
    if (!emails || emails.length === 0) {
      return [];
    }
    // Canonicalise here too, so callers cannot silently miss rows by passing
    // mixed case into the LOWER(email) comparison.
    const lower = emails.map((e) => String(e).toLowerCase());
    const result = await pool.query(
      `SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.student_id,
              u.enabled, u.status, u.created_at, u.updated_at,
              u.role_id, r.name as role_name
       FROM users u
       LEFT JOIN roles r ON u.role_id = r.id
       WHERE LOWER(u.email) = ANY($1)`,
      [lower]
    );
    return result.rows;
  }

  static async findByUsernames(usernames) {
    if (!usernames || usernames.length === 0) {
      return [];
    }
    const lower = usernames.map((u) => u.toLowerCase());
    const result = await pool.query(
      `SELECT u.id, u.username, u.email, u.password_hash, u.first_name, u.last_name,
              u.student_id, u.enabled, u.status,
              u.role_id, r.name as role_name
       FROM users u
       LEFT JOIN roles r ON u.role_id = r.id
       WHERE LOWER(u.username) = ANY($1)`,
      [lower]
    );
    return result.rows;
  }

  static async findByStudentIds(studentIds) {
    if (!studentIds || studentIds.length === 0) {
      return [];
    }
    const result = await pool.query(
      `SELECT id, username, email, first_name, last_name, student_id, enabled, status, created_at, updated_at, role_id
       FROM users WHERE student_id = ANY($1)`,
      [studentIds]
    );
    return result.rows;
  }

  /**
   * @param {object} userData
   * @param {import('./AuditLog').Audit|{selfRegistered: true}} audit
   */
  static async create(userData, audit) {
    const { username, email, password, firstName, lastName, studentId, roleId } = userData;

    // If no password provided the account starts as 'pending'; the user sets a password via email link
    let passwordHash = null;
    let status = 'pending';
    if (password) {
      passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
      status = 'active';
    }

    return withTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO users (username, email, password_hash, first_name, last_name, student_id, role_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, username, email, first_name, last_name, student_id, enabled, status, created_at,
                   (SELECT name FROM roles WHERE id = role_id) AS role_name`,
        [username, email, passwordHash, firstName || username, lastName || username, studentId || null, roleId, status]
      );
      const user = rows[0];
      const actor = audit?.selfRegistered ? { actorId: user.id } : audit;
      await AuditLog.record(client, actor, [
        { action: ACTIONS.USER_CREATED, userId: user.id, details: { role: user.role_name } },
      ]);
      return user;
    });
  }

  /**
   * Update a user, refusing to disable or demote the last enabled admin.
   * Changing the role to a staff role also removes the user from all groups,
   * because only regular users can be group members. Changing it away from
   * subject manager clears the subjects they manage.
   *
   * @param {import('./AuditLog').Audit} audit
   * @throws {Error} statusCode 400 when no enabled admin would remain.
   */
  static update(id, updates, audit) {
    const setClauses = [];
    const values = [];
    let paramIndex = 1;

    for (const [jsKey, dbCol] of Object.entries(UPDATABLE_FIELDS)) {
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

    const sql = `UPDATE users SET ${setClauses.join(', ')} WHERE id = $${paramIndex}
       RETURNING id, username, email, first_name, last_name, student_id, enabled, status, created_at, updated_at, role_id`;

    const canRemoveAdmin = updates.enabled === false || updates.roleId !== undefined;
    return withTransaction(async (client) => {
      if (canRemoveAdmin) {
        await client.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_INVARIANT_LOCK]);
      }
      const { rows: before } = await client.query(
        `SELECT username, email, first_name, last_name, student_id, role_id, enabled, status
         FROM users WHERE id = $1 FOR UPDATE`,
        [id]
      );
      const { rows: after } = await client.query(sql, values);
      if (canRemoveAdmin) {
        await assertEnabledAdminRemains(client);
      }
      const cleared = updates.roleId !== undefined ? await clearAccessForRole(client, id, updates.roleId) : [];
      const changes = after.length > 0 ? await describeUpdate(client, before[0], after[0]) : [];
      await AuditLog.record(client, audit, [...changes, ...cleared]);
      return after[0] || null;
    });
  }

  /** Hash a password without writing it, for callers that own the transaction. */
  static hashPassword(password) {
    return bcrypt.hash(password, BCRYPT_ROUNDS);
  }

  /** @param {import('./AuditLog').Audit} audit */
  static async updatePassword(id, newPassword, audit) {
    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    return withTransaction(async (client) => {
      const { rows } = await client.query(
        `UPDATE users
         SET password_hash = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 RETURNING id, username, email`,
        [passwordHash, id]
      );
      await AuditLog.record(
        client,
        audit,
        rows.map(() => ({ action: ACTIONS.USER_PASSWORD_CHANGED, userId: id, details: { via: 'profile' } }))
      );
      return rows[0];
    });
  }

  /**
   * Delete users, refusing to leave the system without an enabled admin.
   * The survivor count and the delete share one transaction under an advisory
   * lock, so two concurrent requests cannot each count the other's admin as a
   * survivor and both succeed.
   *
   * @param {string[]} ids
   * @param {import('./AuditLog').Audit} audit
   * @returns {Promise<{deleted: number, rows: Array}>}
   * @throws {Error} statusCode 400 when no enabled admin would remain.
   */
  static async deleteMany(ids, audit) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_INVARIANT_LOCK]);
      // Lock in id order, as Subject.setManagers does, so the two cannot deadlock.
      await client.query('SELECT 1 FROM users WHERE id = ANY($1) ORDER BY id FOR UPDATE', [ids]);

      const { rows: survivors } = await client.query(
        `SELECT COUNT(*)::int AS n
         FROM users u JOIN roles r ON r.id = u.role_id
         WHERE r.name = 'admin' AND u.enabled = true AND NOT (u.id = ANY($1))`,
        [ids]
      );
      if (survivors[0].n === 0) {
        const err = new Error('Cannot delete the last enabled admin account');
        err.statusCode = 400;
        throw err;
      }

      const lostAccess = await removeAllAccess(client, ids);
      const result = await client.query('DELETE FROM users WHERE id = ANY($1) RETURNING *', [ids]);
      const deleted = result.rows.map((u) => ({ action: ACTIONS.USER_DELETED, userId: u.id }));
      await AuditLog.record(client, audit, [...deleted, ...lostAccess]);
      await client.query('COMMIT');
      return { deleted: result.rowCount, rows: result.rows };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** @param {import('./AuditLog').Audit} audit */
  static async delete(id, audit) {
    const { rows } = await this.deleteMany([id], audit);
    return rows[0];
  }

  /**
   * Delete multiple users, preserving the enabled-admin invariant.
   *
   * @param {string[]} ids
   * @param {import('./AuditLog').Audit} audit
   * @returns {Promise<number>} Number of rows deleted.
   */
  static async bulkDelete(ids, audit) {
    const { deleted } = await this.deleteMany(ids, audit);
    return deleted;
  }

  static async verifyPassword(password, hash) {
    if (!hash) {
      return false;
    }
    return await bcrypt.compare(password, hash);
  }
}

module.exports = User;
