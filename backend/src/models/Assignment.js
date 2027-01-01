const pool = require('../db/pool');
const { withTransaction } = require('../db/transaction');
const AuditLog = require('./AuditLog');

const { ACTIONS } = AuditLog;

class Assignment {
  static async findAll(filters = {}) {
    const conditions = [];
    const values = [];
    let idx = 1;

    if (filters.subjectId) {
      conditions.push(`a.subject_id = $${idx++}`);
      values.push(filters.subjectId);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
      `SELECT a.*, s.name AS subject_name,
              (SELECT COUNT(*) FROM groups WHERE assignment_id = a.id)::int AS group_count
       FROM assignments a
       JOIN subjects s ON s.id = a.subject_id
       ${where}
       ORDER BY s.name, a.name`,
      values
    );
    return result.rows;
  }

  static async findById(id) {
    const result = await pool.query(
      `SELECT a.*, s.name AS subject_name,
              (SELECT COUNT(*) FROM groups WHERE assignment_id = a.id)::int AS group_count
       FROM assignments a
       JOIN subjects s ON s.id = a.subject_id
       WHERE a.id = $1`,
      [id]
    );
    return result.rows[0] || null;
  }

  static async findByName(subjectId, name) {
    const result = await pool.query('SELECT * FROM assignments WHERE subject_id = $1 AND LOWER(name) = LOWER($2)', [
      subjectId,
      name,
    ]);
    return result.rows[0] || null;
  }

  /**
   * @param {import('./AuditLog').Audit} audit
   * @throws {Error} statusCode 404 when the subject is gone.
   */
  static create(subjectId, name, audit) {
    return withTransaction(async (client) => {
      // The subject may have been deleted since the caller checked it
      const subject = await client.query('SELECT 1 FROM subjects WHERE id = $1 FOR KEY SHARE', [subjectId]);
      if (subject.rows.length === 0) {
        throw Object.assign(new Error('Subject not found'), { statusCode: 404 });
      }
      const { rows } = await client.query('INSERT INTO assignments (subject_id, name) VALUES ($1, $2) RETURNING *', [
        subjectId,
        name,
      ]);
      await AuditLog.record(client, audit, [{ action: ACTIONS.ASSIGNMENT_CREATED, assignmentId: rows[0].id }]);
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
      const before = await client.query('SELECT name FROM assignments WHERE id = $1 FOR UPDATE', [id]);
      const result = await client.query(
        `UPDATE assignments SET ${setClauses.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
        values
      );
      const previousName = before.rows[0]?.name;
      const renamed = result.rows[0]?.name !== previousName;
      await AuditLog.record(
        client,
        audit,
        renamed ? [{ action: ACTIONS.ASSIGNMENT_RENAMED, assignmentId: id, details: { previousName } }] : []
      );
      return result.rows[0];
    });
  }

  /** @param {import('./AuditLog').Audit} audit */
  static delete(id, audit) {
    return withTransaction(async (client) => {
      const locked = await client.query('SELECT 1 FROM assignments WHERE id = $1 FOR UPDATE', [id]);
      if (locked.rows.length === 0) {
        return undefined;
      }
      // Counted from the rows this transaction locks or deletes itself: a plain
      // count can include a row that someone else is deleting at the same time.
      const groups = await client.query('SELECT 1 FROM groups WHERE assignment_id = $1 ORDER BY id FOR UPDATE', [id]);
      const groupMembers = await client.query('DELETE FROM user_groups WHERE assignment_id = $1', [id]);
      const details = { groups: groups.rowCount, groupMembers: groupMembers.rowCount };
      await AuditLog.record(client, audit, [{ action: ACTIONS.ASSIGNMENT_DELETED, assignmentId: id, details }]);
      const result = await client.query('DELETE FROM assignments WHERE id = $1 RETURNING *', [id]);
      return result.rows[0];
    });
  }

  /**
   * Freeze or unfreeze self-service joining/leaving for one assignment.
   * Replaces the former global config flag, so a manager can only affect the
   * assignments they manage.
   *
   * @param {import('./AuditLog').Audit} audit
   * @returns {Promise<object|null>} The updated row, or null when not found.
   */
  static setJoinLocked(id, locked, audit) {
    return withTransaction(async (client) => {
      const before = await client.query('SELECT join_locked FROM assignments WHERE id = $1 FOR NO KEY UPDATE', [id]);
      const result = await client.query(
        'UPDATE assignments SET join_locked = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *',
        [id, locked]
      );
      const action = locked ? ACTIONS.ASSIGNMENT_JOIN_LOCKED : ACTIONS.ASSIGNMENT_JOIN_UNLOCKED;
      const changed = result.rows.length > 0 && before.rows[0].join_locked !== locked;
      await AuditLog.record(client, audit, changed ? [{ action, assignmentId: id }] : []);
      return result.rows[0] || null;
    });
  }

  /** Assignments in the user's subjects (derived participation, enabled memberships only). */
  static async findForUser(userId) {
    const result = await pool.query(
      `SELECT a.*, s.name AS subject_name
       FROM assignments a
       JOIN subjects s ON s.id = a.subject_id
       JOIN user_subjects us ON us.subject_id = a.subject_id AND us.enabled = true
       WHERE us.user_id = $1
       ORDER BY s.name, a.name`,
      [userId]
    );
    return result.rows;
  }
}

module.exports = Assignment;
