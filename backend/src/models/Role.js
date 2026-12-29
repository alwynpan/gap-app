const pool = require('../db/pool');

class Role {
  static async findAll() {
    const result = await pool.query('SELECT * FROM roles ORDER BY id');
    return result.rows;
  }

  static async findById(id) {
    const result = await pool.query('SELECT * FROM roles WHERE id = $1', [id]);
    return result.rows[0];
  }

  static async findByName(name) {
    const result = await pool.query('SELECT * FROM roles WHERE name = $1', [name]);
    return result.rows[0];
  }

  static async create(name) {
    const result = await pool.query('INSERT INTO roles (name) VALUES ($1) RETURNING *', [name]);
    return result.rows[0];
  }

  /**
   * Lock a user row against role changes and deletion, then read the role.
   *
   * The role is read by a second statement: the locking SELECT would join
   * `roles` using the snapshot from before a lock wait.
   *
   * @param {object} client - Client of the open transaction that holds the lock.
   * @returns {Promise<string|null>} The role name, or null if the user does not exist.
   */
  static async lockUserRole(client, userId) {
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR SHARE', [userId]);
    const result = await client.query('SELECT r.name FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1', [
      userId,
    ]);
    return result.rows[0]?.name ?? null;
  }
}

module.exports = Role;
