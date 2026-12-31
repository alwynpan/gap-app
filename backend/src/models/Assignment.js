const pool = require('../db/pool');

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

  static async create(subjectId, name) {
    const result = await pool.query('INSERT INTO assignments (subject_id, name) VALUES ($1, $2) RETURNING *', [
      subjectId,
      name,
    ]);
    return result.rows[0];
  }

  static async update(id, updates) {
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

    const result = await pool.query(
      `UPDATE assignments SET ${setClauses.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      values
    );
    return result.rows[0];
  }

  static async delete(id) {
    const result = await pool.query('DELETE FROM assignments WHERE id = $1 RETURNING *', [id]);
    return result.rows[0];
  }

  /**
   * Freeze or unfreeze self-service joining/leaving for one assignment.
   * Replaces the former global config flag, so a manager can only affect the
   * assignments they manage.
   *
   * @returns {Promise<object|null>} The updated row, or null when not found.
   */
  static async setJoinLocked(id, locked) {
    const result = await pool.query(
      'UPDATE assignments SET join_locked = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *',
      [id, locked]
    );
    return result.rows[0] || null;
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
