const pool = require('../db/pool');

const ACTIONS = Object.freeze({
  USER_CREATED: 'user.created',
  USER_UPDATED: 'user.updated',
  USER_DELETED: 'user.deleted',
  USER_PASSWORD_CHANGED: 'user.password_changed',
  USER_SETUP_EMAIL_REQUESTED: 'user.setup_email_requested',
  SUBJECT_CREATED: 'subject.created',
  SUBJECT_RENAMED: 'subject.renamed',
  SUBJECT_DELETED: 'subject.deleted',
  MANAGER_ADDED: 'manager.added',
  MANAGER_REMOVED: 'manager.removed',
  MEMBER_ADDED: 'member.added',
  MEMBER_REMOVED: 'member.removed',
  MEMBER_SUSPENDED: 'member.suspended',
  MEMBER_ENABLED: 'member.enabled',
  ASSIGNMENT_CREATED: 'assignment.created',
  ASSIGNMENT_RENAMED: 'assignment.renamed',
  ASSIGNMENT_DELETED: 'assignment.deleted',
  ASSIGNMENT_JOIN_LOCKED: 'assignment.join_locked',
  ASSIGNMENT_JOIN_UNLOCKED: 'assignment.join_unlocked',
  GROUP_CREATED: 'group.created',
  GROUP_UPDATED: 'group.updated',
  GROUP_DELETED: 'group.deleted',
  GROUP_JOINED: 'group.joined',
  GROUP_LEFT: 'group.left',
  GROUP_MEMBER_ADDED: 'group.member_added',
  GROUP_MEMBER_MOVED: 'group.member_moved',
  GROUP_MEMBER_REMOVED: 'group.member_removed',
});

const RETENTION = '2 years';

/**
 * Who made a change, and how. Model methods that make a recorded change take one.
 *
 * @typedef {object} Audit
 * @property {string} actorId The account that made the change.
 * @property {'import'} [source] Set when the change came from a file import.
 */

/**
 * One change. Give only the deepest ID: the assignment and subject of a group,
 * and all names, are looked up.
 *
 * @typedef {object} AuditEntry
 * @property {string} action One of AuditLog.ACTIONS.
 * @property {string} [userId] The account the change is about.
 * @property {string} [subjectId]
 * @property {string} [assignmentId]
 * @property {string} [groupId]
 * @property {object} [details] Never personal data: people are stored by ID only.
 */

/** History of changes (audit_log table). Only admins may ever read it. */
class AuditLog {
  /**
   * Write history rows inside the transaction that makes the change, so neither
   * is saved without the other. Record a deletion before deleting, while the
   * names can still be looked up.
   *
   * @param {import('pg').PoolClient} client Client of the open transaction.
   * @param {Audit} audit
   * @param {AuditEntry[]} entries Empty when nothing really changed.
   * @throws {Error} When the caller did not say who made the change.
   */
  static async record(client, audit, entries) {
    if (!audit?.actorId) {
      throw new Error('The history needs the account that made the change');
    }
    if (entries.length === 0) {
      return;
    }
    const rows = entries.map(({ details, ...entry }) => {
      const allDetails = { ...details, ...(audit.source && { source: audit.source }) };
      return Object.keys(allDetails).length > 0 ? { ...entry, details: allDetails } : entry;
    });
    await client.query(
      `INSERT INTO audit_log (actor_id, action, user_id, subject_id, subject_name,
                              assignment_id, assignment_name, group_id, group_name, details)
       SELECT $1, e.action, e.user_id, COALESCE(a.subject_id, e.subject_id), s.name,
              COALESCE(g.assignment_id, e.assignment_id), a.name, e.group_id, g.name, e.details
       FROM ROWS FROM (
         jsonb_to_recordset($2::jsonb) AS ("action" text, "userId" uuid, "subjectId" uuid,
                                           "assignmentId" uuid, "groupId" uuid, "details" jsonb)
       ) WITH ORDINALITY AS e(action, user_id, subject_id, assignment_id, group_id, details, position)
       LEFT JOIN groups g ON g.id = e.group_id
       LEFT JOIN assignments a ON a.id = COALESCE(g.assignment_id, e.assignment_id)
       LEFT JOIN subjects s ON s.id = COALESCE(a.subject_id, e.subject_id)
       ORDER BY e.position`,
      [audit.actorId, JSON.stringify(rows)]
    );
  }

  /** Delete rows past the retention period. Returns the number of deleted rows. */
  static async deleteExpired() {
    const result = await pool.query('DELETE FROM audit_log WHERE created_at < now() - $1::interval', [RETENTION]);
    return result.rowCount;
  }
}

AuditLog.ACTIONS = ACTIONS;

module.exports = AuditLog;
