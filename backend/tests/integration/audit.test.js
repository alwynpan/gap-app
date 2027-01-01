'use strict';

/**
 * History (audit_log) tests.
 *
 * CASES holds at least one request for every route that changes data. Each one
 * is checked twice: it must write exactly the expected history rows, and it must
 * save nothing at all when those rows cannot be written. A new route without a
 * case fails the first test in this file.
 */

const mockRoutes = [];
jest.mock('fastify', () => (options) => {
  const app = jest.requireActual('fastify')(options);
  app.addHook('onRoute', ({ method, url }) => {
    for (const verb of [method].flat()) {
      mockRoutes.push(`${verb} ${url}`);
    }
  });
  return app;
});

const crypto = require('crypto');
const { buildTestServer, closeTestServer } = require('./helpers/server');
const {
  cleanDatabase,
  createUser,
  createSubject,
  createAssignment,
  createGroup,
  addUserToSubject,
  assignManager,
  addUserToGroup,
  loginAs,
  getPool,
} = require('./helpers/db');
const AuditLog = require('../../src/models/AuditLog');
const Subject = require('../../src/models/Subject');

const SETUP_TOKEN = 'a'.repeat(64);

// These change no account, subject, assignment, group or membership
const NOT_RECORDED = ['POST /api/auth/login', 'POST /api/auth/logout', 'POST /api/auth/forgot-password'];

let app;
let world;

/** The full audit_log row expected for one change. */
function row({ action, actor, user = null, subject = null, assignment = null, group = null, details = null }) {
  return {
    action,
    actor_id: actor.id,
    user_id: user?.id ?? null,
    subject_id: subject?.id ?? null,
    subject_name: subject?.name ?? null,
    assignment_id: assignment?.id ?? null,
    assignment_name: assignment?.name ?? null,
    group_id: group?.id ?? null,
    group_name: group?.name ?? null,
    details,
  };
}

async function readHistory() {
  const { rows } = await getPool().query(
    `SELECT action, actor_id, user_id, subject_id, subject_name, assignment_id, assignment_name,
            group_id, group_name, details
     FROM audit_log ORDER BY id`
  );
  return rows;
}

async function findUser(username) {
  const { rows } = await getPool().query('SELECT id FROM users WHERE username = $1', [username]);
  return rows[0];
}

/** Everything the history must stay in step with, as comparable text. */
async function snapshot() {
  const { rows } = await getPool().query(`
    SELECT 'users' AS source, t::text AS data FROM users t
    UNION ALL SELECT 'subjects', t::text FROM subjects t
    UNION ALL SELECT 'assignments', t::text FROM assignments t
    UNION ALL SELECT 'groups', t::text FROM groups t
    UNION ALL SELECT 'user_subjects', t::text FROM user_subjects t
    UNION ALL SELECT 'user_groups', t::text FROM user_groups t
    UNION ALL SELECT 'subject_managers', t::text FROM subject_managers t
    UNION ALL SELECT 'password_reset_tokens', t::text FROM password_reset_tokens t
    ORDER BY 1, 2`);
  return rows;
}

async function send({ as, request }) {
  const { method, url, payload } = request(world);
  const headers = as ? { authorization: `Bearer ${world.tokens[as]}` } : {};
  return app.inject({ method, url: `/api${url}`, headers, ...(payload && { payload }) });
}

/**
 * Biology has the assignment Essay with groups Red and Blue. The manager manages
 * it, the student is in Red, and the newcomer has an account but no subject.
 */
async function buildWorld() {
  const { rows } = await getPool().query(`SELECT id FROM users WHERE username = 'admin'`);
  const manager = await createUser({ username: 'manager', email: 'manager@test.com', role: 'subject_manager' });
  const student = await createUser({ username: 'student', email: 'student@test.com', studentId: 'S100' });
  const newcomer = await createUser({ username: 'newcomer', email: 'newcomer@test.com' });
  const subject = await createSubject({ name: 'Biology' });
  const assignment = await createAssignment({ subjectId: subject.id, name: 'Essay' });
  const red = await createGroup({ assignmentId: assignment.id, name: 'Red' });
  const blue = await createGroup({ assignmentId: assignment.id, name: 'Blue' });
  await assignManager(manager.id, subject.id);
  await addUserToSubject(student.id, subject.id);
  await addUserToGroup(student.id, red.id, assignment.id);
  const tokens = {
    admin: await loginAs(app, 'admin', 'AdminPass123!'),
    manager: await loginAs(app, 'manager', 'TestPass123!'),
    student: await loginAs(app, 'student', 'TestPass123!'),
  };
  return { admin: rows[0], manager, student, newcomer, subject, assignment, red, blue, tokens };
}

/** Deleting the student also ends the membership and the placement. */
function deletedStudentRows({ admin: actor, student: user, subject, assignment, red: group }) {
  const details = { cause: 'user.deleted' };
  return [
    row({ action: 'user.deleted', actor, user }),
    row({ action: 'member.removed', actor, user, subject, details }),
    row({ action: 'group.member_removed', actor, user, subject, assignment, group, details }),
  ];
}

/** Deleting a group also ends the placement of everyone in it. */
function deletedGroupRows({ manager: actor, subject, assignment }, group, members) {
  const place = { actor, subject, assignment, group };
  return [
    row({ action: 'group.deleted', ...place, details: { groupMembers: members.length } }),
    ...members.map((user) =>
      row({ action: 'group.member_removed', ...place, user, details: { cause: 'group.deleted' } })
    ),
  ];
}

const CASES = [
  {
    name: 'registering an account',
    route: 'POST /api/auth/register',
    request: () => ({
      method: 'POST',
      url: '/auth/register',
      payload: { username: 'selfreg', email: 'selfreg@test.com', firstName: 'Self', lastName: 'Reg' },
    }),
    expected: async () => {
      const user = await findUser('selfreg');
      return [row({ action: 'user.created', actor: user, user, details: { role: 'user' } })];
    },
  },
  {
    name: 'setting a password from an email link',
    route: 'POST /api/auth/set-password',
    prepare: async (w) => {
      await getPool().query(`UPDATE users SET status = 'pending' WHERE id = $1`, [w.newcomer.id]);
      await getPool().query(
        `INSERT INTO password_reset_tokens (user_id, token, token_type, expires_at)
         VALUES ($1, $2, 'setup', now() + INTERVAL '1 hour')`,
        [w.newcomer.id, crypto.createHash('sha256').update(SETUP_TOKEN).digest('hex')]
      );
    },
    request: () => ({
      method: 'POST',
      url: '/auth/set-password',
      payload: { token: SETUP_TOKEN, password: 'BrandNew123!' },
    }),
    expected: (w) => [
      row({ action: 'user.password_changed', actor: w.newcomer, user: w.newcomer, details: { via: 'setup_link' } }),
    ],
  },
  {
    name: 'creating a student with a subject and a group',
    steps: ['user.created', 'member.added', 'group.member_added', 'user.setup_email_requested'],
    route: 'POST /api/users',
    as: 'manager',
    request: (w) => ({
      method: 'POST',
      url: '/users',
      payload: {
        username: 'created',
        email: 'created@test.com',
        firstName: 'Cre',
        lastName: 'Ated',
        subjectIds: [w.subject.id],
        assignmentId: w.assignment.id,
        groupId: w.blue.id,
      },
    }),
    expected: async (w) => {
      const user = await findUser('created');
      const { manager: actor, subject, assignment, blue: group } = w;
      return [
        row({ action: 'user.created', actor, user, details: { role: 'user' } }),
        row({ action: 'member.added', actor, user, subject }),
        row({ action: 'group.member_added', actor, user, subject, assignment, group }),
        row({ action: 'user.setup_email_requested', actor, user }),
      ];
    },
  },
  {
    name: 'creating a subject manager',
    steps: ['user.created', 'manager.added'],
    route: 'POST /api/users',
    as: 'admin',
    request: (w) => ({
      method: 'POST',
      url: '/users',
      payload: {
        username: 'newsm',
        email: 'newsm@test.com',
        firstName: 'New',
        lastName: 'Manager',
        role: 'subject_manager',
        managedSubjectIds: [w.subject.id],
        sendSetupEmail: false,
      },
    }),
    expected: async (w) => {
      const user = await findUser('newsm');
      return [
        row({ action: 'user.created', actor: w.admin, user, details: { role: 'subject_manager' } }),
        row({ action: 'manager.added', actor: w.admin, user, subject: w.subject }),
      ];
    },
  },
  {
    name: 'moving a student to another group',
    route: 'PUT /api/users/:id/group',
    as: 'manager',
    request: (w) => ({
      method: 'PUT',
      url: `/users/${w.student.id}/group`,
      payload: { assignmentId: w.assignment.id, groupId: w.blue.id },
    }),
    expected: (w) => [
      row({
        action: 'group.member_moved',
        actor: w.manager,
        user: w.student,
        subject: w.subject,
        assignment: w.assignment,
        group: w.blue,
        details: { fromGroupId: w.red.id, fromGroupName: 'Red' },
      }),
    ],
  },
  {
    name: 'taking a student out of a group',
    route: 'PUT /api/users/:id/group',
    as: 'manager',
    request: (w) => ({
      method: 'PUT',
      url: `/users/${w.student.id}/group`,
      payload: { assignmentId: w.assignment.id, groupId: null, expectedGroupId: w.red.id },
    }),
    expected: (w) => [
      row({
        action: 'group.member_removed',
        actor: w.manager,
        user: w.student,
        subject: w.subject,
        assignment: w.assignment,
        group: w.red,
      }),
    ],
  },
  {
    name: 'editing your own profile',
    route: 'PUT /api/users/:id',
    as: 'student',
    // The page sends every field, so only the real change may be recorded
    request: (w) => ({
      method: 'PUT',
      url: `/users/${w.student.id}`,
      payload: { email: 'student@test.com', firstName: 'Changed', lastName: 'User', studentId: 'S100' },
    }),
    expected: (w) => [
      row({ action: 'user.updated', actor: w.student, user: w.student, details: { fields: ['firstName'] } }),
    ],
  },
  {
    name: 'promoting a student who is in a group',
    route: 'PUT /api/users/:id',
    as: 'admin',
    request: (w) => ({ method: 'PUT', url: `/users/${w.student.id}`, payload: { role: 'subject_manager' } }),
    expected: (w) => [
      row({
        action: 'user.updated',
        actor: w.admin,
        user: w.student,
        details: { fields: ['role'], role: { from: 'user', to: 'subject_manager' } },
      }),
      row({
        action: 'group.member_removed',
        actor: w.admin,
        user: w.student,
        subject: w.subject,
        assignment: w.assignment,
        group: w.red,
        details: { cause: 'user.updated' },
      }),
    ],
  },
  {
    name: 'demoting and disabling a subject manager',
    route: 'PUT /api/users/:id',
    as: 'admin',
    request: (w) => ({
      method: 'PUT',
      url: `/users/${w.manager.id}`,
      payload: { role: 'user', enabled: false },
    }),
    expected: (w) => [
      row({
        action: 'user.updated',
        actor: w.admin,
        user: w.manager,
        details: {
          fields: ['role', 'enabled', 'status'],
          role: { from: 'subject_manager', to: 'user' },
          enabled: false,
        },
      }),
      row({
        action: 'manager.removed',
        actor: w.admin,
        user: w.manager,
        subject: w.subject,
        details: { cause: 'user.updated' },
      }),
    ],
  },
  {
    name: 'changing your own password',
    route: 'PUT /api/users/:id/password',
    as: 'student',
    request: (w) => ({
      method: 'PUT',
      url: `/users/${w.student.id}/password`,
      payload: { currentPassword: 'TestPass123!', newPassword: 'BrandNew123!' },
    }),
    expected: (w) => [
      row({ action: 'user.password_changed', actor: w.student, user: w.student, details: { via: 'profile' } }),
    ],
  },
  {
    name: 'deleting an account',
    route: 'DELETE /api/users/:id',
    as: 'admin',
    request: (w) => ({ method: 'DELETE', url: `/users/${w.student.id}` }),
    expected: (w) => deletedStudentRows(w),
  },
  {
    name: 'deleting the account of a subject manager',
    route: 'DELETE /api/users/:id',
    as: 'admin',
    request: (w) => ({ method: 'DELETE', url: `/users/${w.manager.id}` }),
    expected: (w) => [
      row({ action: 'user.deleted', actor: w.admin, user: w.manager }),
      row({
        action: 'manager.removed',
        actor: w.admin,
        user: w.manager,
        subject: w.subject,
        details: { cause: 'user.deleted' },
      }),
    ],
  },
  {
    name: 'deleting several accounts',
    route: 'DELETE /api/users/bulk',
    as: 'admin',
    request: (w) => ({ method: 'DELETE', url: '/users/bulk', payload: { ids: [w.student.id, w.newcomer.id] } }),
    expected: (w) => [...deletedStudentRows(w), row({ action: 'user.deleted', actor: w.admin, user: w.newcomer })],
  },
  {
    name: 'importing a class list that updates one account and creates another',
    steps: ['user.updated', 'user.created', 'user.setup_email_requested', 'member.added'],
    route: 'POST /api/users/import',
    as: 'admin',
    request: (w) => ({
      method: 'POST',
      url: '/users/import',
      payload: {
        subjectId: w.subject.id,
        conflictAction: 'overwrite',
        sendSetupEmail: true,
        users: [
          { username: 'newcomer', email: 'newcomer@test.com', firstName: 'Renamed', lastName: 'User' },
          { username: 'imported', email: 'imported@test.com', firstName: 'Im', lastName: 'Ported' },
        ],
      },
    }),
    expected: async (w) => {
      const user = await findUser('imported');
      const { admin: actor, newcomer, subject } = w;
      const details = { source: 'import' };
      return [
        row({ action: 'user.updated', actor, user: newcomer, details: { fields: ['firstName'], ...details } }),
        row({ action: 'user.created', actor, user, details: { role: 'user', ...details } }),
        row({ action: 'user.setup_email_requested', actor, user, details }),
        row({ action: 'member.added', actor, user: newcomer, subject, details }),
        row({ action: 'member.added', actor, user, subject, details }),
      ];
    },
  },
  {
    name: 'sending setup emails',
    route: 'POST /api/users/send-setup-emails',
    as: 'admin',
    prepare: (w) => getPool().query(`UPDATE users SET status = 'pending' WHERE id = $1`, [w.newcomer.id]),
    request: (w) => ({ method: 'POST', url: '/users/send-setup-emails', payload: { userIds: [w.newcomer.id] } }),
    expected: (w) => [row({ action: 'user.setup_email_requested', actor: w.admin, user: w.newcomer })],
  },
  {
    name: 'creating a subject',
    route: 'POST /api/subjects',
    as: 'admin',
    request: () => ({ method: 'POST', url: '/subjects', payload: { name: 'Physics' } }),
    expected: async (w, body) => [row({ action: 'subject.created', actor: w.admin, subject: body.subject })],
  },
  {
    name: 'renaming a subject',
    route: 'PUT /api/subjects/:id',
    as: 'manager',
    request: (w) => ({ method: 'PUT', url: `/subjects/${w.subject.id}`, payload: { name: 'Zoology' } }),
    expected: (w) => [
      row({
        action: 'subject.renamed',
        actor: w.manager,
        subject: { id: w.subject.id, name: 'Zoology' },
        details: { previousName: 'Biology' },
      }),
    ],
  },
  {
    name: 'deleting a subject',
    route: 'DELETE /api/subjects/:id',
    as: 'admin',
    request: (w) => ({ method: 'DELETE', url: `/subjects/${w.subject.id}` }),
    expected: (w) => [
      row({
        action: 'subject.deleted',
        actor: w.admin,
        subject: w.subject,
        details: { assignments: 1, groups: 2, members: 1, managers: 1, groupMembers: 1 },
      }),
    ],
  },
  {
    name: 'adding a student to a subject',
    route: 'POST /api/subjects/:id/users',
    as: 'manager',
    request: (w) => ({
      method: 'POST',
      url: `/subjects/${w.subject.id}/users`,
      payload: { email: 'newcomer@test.com' },
    }),
    expected: (w) => [row({ action: 'member.added', actor: w.manager, user: w.newcomer, subject: w.subject })],
  },
  {
    name: 'suspending a student',
    route: 'PUT /api/subjects/:id/users/:userId',
    as: 'manager',
    request: (w) => ({
      method: 'PUT',
      url: `/subjects/${w.subject.id}/users/${w.student.id}`,
      payload: { enabled: false },
    }),
    expected: (w) => [
      row({ action: 'member.suspended', actor: w.manager, user: w.student, subject: w.subject }),
      row({
        action: 'group.member_removed',
        actor: w.manager,
        user: w.student,
        subject: w.subject,
        assignment: w.assignment,
        group: w.red,
        details: { cause: 'member.suspended' },
      }),
    ],
  },
  {
    name: 'enabling a suspended student',
    route: 'PUT /api/subjects/:id/users/:userId',
    as: 'manager',
    prepare: (w) => addUserToSubject(w.newcomer.id, w.subject.id, false),
    request: (w) => ({
      method: 'PUT',
      url: `/subjects/${w.subject.id}/users/${w.newcomer.id}`,
      payload: { enabled: true },
    }),
    expected: (w) => [row({ action: 'member.enabled', actor: w.manager, user: w.newcomer, subject: w.subject })],
  },
  {
    name: 'removing a student from a subject',
    route: 'DELETE /api/subjects/:id/users/:userId',
    as: 'manager',
    request: (w) => ({ method: 'DELETE', url: `/subjects/${w.subject.id}/users/${w.student.id}` }),
    expected: (w) => [
      row({ action: 'member.removed', actor: w.manager, user: w.student, subject: w.subject }),
      row({
        action: 'group.member_removed',
        actor: w.manager,
        user: w.student,
        subject: w.subject,
        assignment: w.assignment,
        group: w.red,
        details: { cause: 'member.removed' },
      }),
    ],
  },
  {
    name: 'replacing the managers of a subject',
    route: 'PUT /api/subjects/:id/managers',
    as: 'admin',
    prepare: async (w) => {
      w.kept = await createUser({ username: 'kept', email: 'kept@test.com', role: 'subject_manager' });
      w.chosen = await createUser({ username: 'chosen', email: 'chosen@test.com', role: 'subject_manager' });
      await assignManager(w.kept.id, w.subject.id);
    },
    request: (w) => ({
      method: 'PUT',
      url: `/subjects/${w.subject.id}/managers`,
      payload: { userIds: [w.kept.id, w.chosen.id] },
    }),
    // The manager who stays is not a change
    expected: (w) => [
      row({ action: 'manager.removed', actor: w.admin, user: w.manager, subject: w.subject }),
      row({ action: 'manager.added', actor: w.admin, user: w.chosen, subject: w.subject }),
    ],
  },
  {
    name: 'creating an assignment',
    route: 'POST /api/assignments',
    as: 'manager',
    request: (w) => ({ method: 'POST', url: '/assignments', payload: { subjectId: w.subject.id, name: 'Report' } }),
    expected: (w, body) => [
      row({ action: 'assignment.created', actor: w.manager, subject: w.subject, assignment: body.assignment }),
    ],
  },
  {
    name: 'renaming an assignment',
    route: 'PUT /api/assignments/:id',
    as: 'manager',
    request: (w) => ({ method: 'PUT', url: `/assignments/${w.assignment.id}`, payload: { name: 'Report' } }),
    expected: (w) => [
      row({
        action: 'assignment.renamed',
        actor: w.manager,
        subject: w.subject,
        assignment: { id: w.assignment.id, name: 'Report' },
        details: { previousName: 'Essay' },
      }),
    ],
  },
  {
    name: 'deleting an assignment',
    route: 'DELETE /api/assignments/:id',
    as: 'manager',
    request: (w) => ({ method: 'DELETE', url: `/assignments/${w.assignment.id}` }),
    expected: (w) => [
      row({
        action: 'assignment.deleted',
        actor: w.manager,
        subject: w.subject,
        assignment: w.assignment,
        details: { groups: 2, groupMembers: 1 },
      }),
    ],
  },
  {
    name: 'locking group joining',
    route: 'PUT /api/assignments/:id/join-lock',
    as: 'manager',
    request: (w) => ({
      method: 'PUT',
      url: `/assignments/${w.assignment.id}/join-lock`,
      payload: { joinLocked: true },
    }),
    expected: (w) => [
      row({ action: 'assignment.join_locked', actor: w.manager, subject: w.subject, assignment: w.assignment }),
    ],
  },
  {
    name: 'unlocking group joining',
    route: 'PUT /api/assignments/:id/join-lock',
    as: 'manager',
    prepare: (w) => getPool().query('UPDATE assignments SET join_locked = true WHERE id = $1', [w.assignment.id]),
    request: (w) => ({
      method: 'PUT',
      url: `/assignments/${w.assignment.id}/join-lock`,
      payload: { joinLocked: false },
    }),
    expected: (w) => [
      row({ action: 'assignment.join_unlocked', actor: w.manager, subject: w.subject, assignment: w.assignment }),
    ],
  },
  {
    name: 'importing group mappings',
    steps: ['group.member_moved', 'group.member_added'],
    route: 'POST /api/assignments/:id/import-mappings',
    as: 'manager',
    prepare: (w) => addUserToSubject(w.newcomer.id, w.subject.id),
    request: (w) => ({
      method: 'POST',
      url: `/assignments/${w.assignment.id}/import-mappings`,
      payload: {
        rows: [
          { email: 'student@test.com', groupName: 'Blue' },
          { email: 'newcomer@test.com', groupName: 'Red' },
        ],
      },
    }),
    expected: (w) => [
      row({
        action: 'group.member_moved',
        actor: w.manager,
        user: w.student,
        subject: w.subject,
        assignment: w.assignment,
        group: w.blue,
        details: { fromGroupId: w.red.id, fromGroupName: 'Red', source: 'import' },
      }),
      row({
        action: 'group.member_added',
        actor: w.manager,
        user: w.newcomer,
        subject: w.subject,
        assignment: w.assignment,
        group: w.red,
        details: { source: 'import' },
      }),
    ],
  },
  {
    name: 'creating a group',
    route: 'POST /api/groups',
    as: 'manager',
    request: (w) => ({ method: 'POST', url: '/groups', payload: { assignmentId: w.assignment.id, name: 'Green' } }),
    expected: (w, body) => [
      row({
        action: 'group.created',
        actor: w.manager,
        subject: w.subject,
        assignment: w.assignment,
        group: body.group,
      }),
    ],
  },
  {
    name: 'creating several groups',
    route: 'POST /api/groups/bulk',
    as: 'manager',
    request: (w) => ({
      method: 'POST',
      url: '/groups/bulk',
      payload: { assignmentId: w.assignment.id, groups: [{ name: 'Green' }, { name: 'Pink' }] },
    }),
    expected: (w, body) =>
      body.groups.map((group) =>
        row({ action: 'group.created', actor: w.manager, subject: w.subject, assignment: w.assignment, group })
      ),
  },
  {
    name: 'changing a group',
    route: 'PUT /api/groups/:id',
    as: 'manager',
    request: (w) => ({
      method: 'PUT',
      url: `/groups/${w.red.id}`,
      payload: { name: 'Crimson', enabled: true, maxMembers: 4 },
    }),
    expected: (w) => [
      row({
        action: 'group.updated',
        actor: w.manager,
        subject: w.subject,
        assignment: w.assignment,
        group: { id: w.red.id, name: 'Crimson' },
        details: { fields: ['name', 'maxMembers'], previousName: 'Red', maxMembers: { from: null, to: 4 } },
      }),
    ],
  },
  {
    name: 'disabling a group and removing its limit',
    route: 'PUT /api/groups/:id',
    as: 'manager',
    prepare: (w) => getPool().query('UPDATE groups SET max_members = 4 WHERE id = $1', [w.red.id]),
    request: (w) => ({ method: 'PUT', url: `/groups/${w.red.id}`, payload: { enabled: false, maxMembers: null } }),
    expected: (w) => [
      row({
        action: 'group.updated',
        actor: w.manager,
        subject: w.subject,
        assignment: w.assignment,
        group: w.red,
        details: { fields: ['enabled', 'maxMembers'], enabled: false, maxMembers: { from: 4, to: null } },
      }),
    ],
  },
  {
    name: 'deleting a group',
    route: 'DELETE /api/groups/:id',
    as: 'manager',
    request: (w) => ({ method: 'DELETE', url: `/groups/${w.red.id}` }),
    expected: (w) => deletedGroupRows(w, w.red, [w.student]),
  },
  {
    name: 'deleting several groups',
    route: 'DELETE /api/groups/bulk',
    as: 'manager',
    prepare: async (w) => {
      w.green = await createGroup({ assignmentId: w.assignment.id, name: 'Green' });
      await addUserToSubject(w.newcomer.id, w.subject.id);
      await addUserToGroup(w.newcomer.id, w.blue.id, w.assignment.id);
    },
    request: (w) => ({
      method: 'DELETE',
      url: '/groups/bulk',
      payload: { ids: [w.red.id, w.blue.id, w.green.id] },
    }),
    expected: (w) => [
      ...deletedGroupRows(w, w.red, [w.student]),
      ...deletedGroupRows(w, w.blue, [w.newcomer]),
      ...deletedGroupRows(w, w.green, []),
    ],
  },
  {
    name: 'joining a group',
    route: 'POST /api/groups/:id/join',
    as: 'student',
    prepare: (w) => getPool().query('DELETE FROM user_groups WHERE user_id = $1', [w.student.id]),
    request: (w) => ({ method: 'POST', url: `/groups/${w.blue.id}/join` }),
    expected: (w) => [
      row({
        action: 'group.joined',
        actor: w.student,
        user: w.student,
        subject: w.subject,
        assignment: w.assignment,
        group: w.blue,
      }),
    ],
  },
  {
    name: 'leaving a group',
    route: 'POST /api/groups/:id/leave',
    as: 'student',
    request: (w) => ({ method: 'POST', url: `/groups/${w.red.id}/leave` }),
    expected: (w) => [
      row({
        action: 'group.left',
        actor: w.student,
        user: w.student,
        subject: w.subject,
        assignment: w.assignment,
        group: w.red,
      }),
    ],
  },
];

/** What each history row says is new or changed, in the form `newState` uses. */
const NEW_STATE_OF = {
  'user.created': (r) => `account ${r.user_id}`,
  'user.updated': (r) => `account ${r.user_id}`,
  'user.setup_email_requested': (r) => `link ${r.user_id}`,
  'member.added': (r) => `member ${r.user_id} ${r.subject_id}`,
  'manager.added': (r) => `manager ${r.user_id} ${r.subject_id}`,
  'group.member_added': (r) => `seat ${r.user_id} ${r.group_id}`,
  'group.member_moved': (r) => `seat ${r.user_id} ${r.group_id}`,
};

/** Accounts, memberships, managers, seats and links, each with a value that changes when they do. */
async function readState() {
  const { rows } = await getPool().query(`
    SELECT 'account ' || id AS key, u::text AS value FROM users u
    UNION ALL SELECT 'link ' || user_id, id::text FROM password_reset_tokens
    UNION ALL SELECT concat_ws(' ', 'member', user_id, subject_id), '' FROM user_subjects
    UNION ALL SELECT concat_ws(' ', 'manager', user_id, subject_id), '' FROM subject_managers
    UNION ALL SELECT concat_ws(' ', 'seat', user_id, group_id), '' FROM user_groups`);
  return new Map(rows.map((r) => [r.key, r.value]));
}

/** Refuse some history rows while `work` runs. */
async function refusingHistory(condition, work) {
  await getPool().query(`ALTER TABLE audit_log ADD CONSTRAINT refused CHECK (${condition}) NOT VALID`);
  try {
    return await work();
  } finally {
    await getPool().query('ALTER TABLE audit_log DROP CONSTRAINT refused');
  }
}

/** Rows for the same action have no promised order, so compare them sorted. */
const sorted = (rows) => {
  const key = (r) => [r.action, r.user_id, r.assignment_id, r.group_id].join();
  return [...rows].sort((a, b) => key(a).localeCompare(key(b)));
};

beforeAll(async () => {
  app = await buildTestServer();
});

afterAll(async () => {
  await closeTestServer(app);
});

beforeEach(async () => {
  await cleanDatabase();
  world = await buildWorld();
});

describe('History of changes', () => {
  it('has a case for every route that changes data', () => {
    const changing = mockRoutes.filter((route) => !/^(GET|HEAD|OPTIONS) /.test(route));

    expect(changing.length).toBeGreaterThan(0);
    expect([...new Set([...CASES.map((c) => c.route), ...NOT_RECORDED])].sort()).toEqual([...new Set(changing)].sort());
  });

  it.each(CASES)('records $name', async ({ prepare, expected, ...testCase }) => {
    await prepare?.(world);
    const before = await snapshot();

    const res = await send(testCase);

    expect(res.statusCode).toBeLessThan(300);
    expect(await snapshot()).not.toEqual(before);
    expect(sorted(await readHistory())).toEqual(sorted(await expected(world, res.json())));
  });

  it.each(CASES)('saves nothing when the history of $name cannot be written', async ({ prepare, ...testCase }) => {
    await prepare?.(world);
    const before = await snapshot();

    await refusingHistory('false', () => send(testCase));

    expect(await snapshot()).toEqual(before);
  });

  // These routes save each step on its own, so an earlier step stays when a
  // later one fails. What stays must still be what the history says.
  it.each(CASES.filter((c) => c.steps).flatMap(({ steps, ...c }) => steps.map((refused) => ({ ...c, refused }))))(
    'matches what was saved when $refused fails while $name',
    async ({ prepare, refused, ...testCase }) => {
      await prepare?.(world);
      const before = await readState();

      await refusingHistory(`action <> '${refused}'`, () => send(testCase));

      const changed = [...(await readState())].filter(([key, value]) => before.get(key) !== value).map(([key]) => key);
      const history = await readHistory();
      expect(history.map((r) => r.action)).not.toContain(refused);
      expect(history.map((r) => NEW_STATE_OF[r.action](r)).sort()).toEqual(changed.sort());
    }
  );

  it.each([
    ['the same subject name', 'PUT', (w) => `/subjects/${w.subject.id}`, () => ({ name: 'Biology' })],
    ['the same assignment name', 'PUT', (w) => `/assignments/${w.assignment.id}`, () => ({ name: 'Essay' })],
    ['the same join lock', 'PUT', (w) => `/assignments/${w.assignment.id}/join-lock`, () => ({ joinLocked: false })],
    ['the same group details', 'PUT', (w) => `/groups/${w.red.id}`, () => ({ name: 'Red', enabled: true })],
    [
      'the same group for a student',
      'PUT',
      (w) => `/users/${w.student.id}/group`,
      (w) => ({ assignmentId: w.assignment.id, groupId: w.red.id }),
    ],
    ['the same account details', 'PUT', (w) => `/users/${w.student.id}`, () => ({ firstName: 'Test', role: 'user' })],
    [
      'a student who is already a member',
      'POST',
      (w) => `/subjects/${w.subject.id}/users`,
      () => ({ email: 'student@test.com' }),
    ],
    [
      'an active member as active',
      'PUT',
      (w) => `/subjects/${w.subject.id}/users/${w.student.id}`,
      () => ({ enabled: true }),
    ],
    ['the same managers', 'PUT', (w) => `/subjects/${w.subject.id}/managers`, (w) => ({ userIds: [w.manager.id] })],
  ])('records nothing for %s', async (_name, method, url, payload) => {
    const res = await send({ as: 'admin', request: (w) => ({ method, url: url(w), payload: payload(w) }) });

    expect(res.statusCode).toBe(200);
    expect(await readHistory()).toEqual([]);
  });

  it('records nothing for logins and password reset requests', async () => {
    await loginAs(app, 'student', 'TestPass123!');
    await loginAs(app, 'student', 'wrong-password');
    await send({
      request: () => ({ method: 'POST', url: '/auth/forgot-password', payload: { email: 'student@test.com' } }),
    });

    expect(await readHistory()).toEqual([]);
  });

  it('never stores names, emails, student IDs or passwords', async () => {
    const payload = {
      email: 'secret-mail@test.com',
      firstName: 'SecretFirst',
      lastName: 'SecretLast',
      studentId: 'SECRET1',
    };
    await send({
      as: 'admin',
      request: (w) => ({ method: 'PUT', url: `/users/${w.student.id}`, payload }),
    });
    await send({
      as: 'student',
      request: (w) => ({
        method: 'PUT',
        url: `/users/${w.student.id}/password`,
        payload: { currentPassword: 'TestPass123!', newPassword: 'SecretPass123!' },
      }),
    });

    const history = await readHistory();
    expect(history.map((r) => r.action)).toEqual(['user.updated', 'user.password_changed']);
    expect(history[0].details).toEqual({ fields: ['email', 'firstName', 'lastName', 'studentId'] });
    expect(JSON.stringify(history)).not.toMatch(/secret|student@test\.com|S100/i);
  });

  it('keeps the history of a deleted account and a deleted subject', async () => {
    await send({ as: 'student', request: (w) => ({ method: 'POST', url: `/groups/${w.red.id}/leave` }) });
    await send({ as: 'admin', request: (w) => ({ method: 'DELETE', url: `/users/${w.student.id}` }) });
    await send({ as: 'admin', request: (w) => ({ method: 'DELETE', url: `/subjects/${w.subject.id}` }) });

    const [left] = await readHistory();
    expect(left).toMatchObject({
      action: 'group.left',
      user_id: world.student.id,
      subject_name: 'Biology',
      assignment_name: 'Essay',
      group_name: 'Red',
    });
  });

  it('refuses a change that does not say who made it', async () => {
    await expect(Subject.create('Nobody')).rejects.toThrow('account that made the change');

    expect(await Subject.findByName('Nobody')).toBeNull();
  });
});

describe('AuditLog.deleteExpired', () => {
  it('deletes only rows older than two years', async () => {
    await getPool().query(
      `INSERT INTO audit_log (actor_id, action, created_at)
       VALUES ($1, 'expired', now() - INTERVAL '2 years 1 hour'),
              ($1, 'kept', now() - INTERVAL '2 years' + INTERVAL '1 hour')`,
      [world.admin.id]
    );

    expect(await AuditLog.deleteExpired()).toBe(1);

    expect((await readHistory()).map((r) => r.action)).toEqual(['kept']);
  });
});
