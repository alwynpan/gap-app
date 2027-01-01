const User = require('../models/User');
const Group = require('../models/Group');
const Role = require('../models/Role');
const Subject = require('../models/Subject');
const Assignment = require('../models/Assignment');
const UserGroup = require('../models/UserGroup');
const PasswordResetToken = require('../models/PasswordResetToken');
const { sendPasswordSetupEmail } = require('../services/email');
const {
  sanitize,
  parseBody,
  createUserSchema,
  updateUserSchema,
  updateUserGroupSchema,
  changePasswordSchema,
  importUserRowSchema,
  validateUUID,
  ROLE_VALUES,
} = require('../utils/schemas');
const { logger } = require('../utils/logger');
const config = require('../config/index');

const _parsed = parseInt(process.env.MAX_IMPORT_SIZE || '2000', 10);
const MAX_IMPORT_SIZE = Number.isNaN(_parsed) ? 2000 : _parsed;

const UNIQUE_VIOLATION = '23505';

// Seeded by the migration runner; the recovery account, so it cannot be
// disabled, demoted, or deleted.
const BUILTIN_ADMIN_USERNAME = 'admin';

// Stored when an import has only a first or only a last name
const MISSING_NAME = '-';

/**
 * Map a Postgres unique-violation on the users table to a 409 message.
 * Returns null when the error is not a unique violation.
 */
function uniqueViolationMessage(error) {
  if (error.code !== UNIQUE_VIOLATION) {
    return null;
  }
  if (error.constraint?.includes('student_id')) {
    return 'Student ID already exists';
  }
  if (error.constraint?.includes('email')) {
    return 'Email already exists';
  }
  if (error.constraint?.includes('username')) {
    return 'Username already exists';
  }
  return 'A user with these details already exists';
}

/** The account details a manager needs to confirm they have the right student. */
function describeStudent({ username, email, first_name: firstName, last_name: lastName }) {
  return { username, email, firstName, lastName };
}

async function usersRoutes(fastify, _options) {
  const isDev = config.app.nodeEnv === 'development';

  // Get all users (admin only) — supports ?role=, ?status=, ?subjectId=,
  // ?assignmentId= and ?groupId= (uuid or 'none') filters.
  fastify.get(
    '/users',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
        const allowed = await fastify.requireAdmin(request, reply);
        if (!allowed) {
          return reply;
        }
      },
    },
    async (request, reply) => {
      try {
        const { role, status, subjectId, assignmentId, groupId } = request.query || {};

        const VALID_STATUSES = ['active', 'inactive', 'pending'];
        if (status !== undefined && !VALID_STATUSES.includes(status)) {
          return reply.code(400).send({ error: 'Invalid status filter' });
        }
        if (role !== undefined && !ROLE_VALUES.includes(role)) {
          return reply.code(400).send({ error: 'Invalid role filter' });
        }
        if (subjectId !== undefined && !validateUUID(subjectId)) {
          return reply.code(400).send({ error: 'Invalid subjectId filter' });
        }
        if (assignmentId !== undefined && !validateUUID(assignmentId)) {
          return reply.code(400).send({ error: 'Invalid assignmentId filter' });
        }
        if (groupId !== undefined && groupId !== 'none' && !validateUUID(groupId)) {
          return reply.code(400).send({ error: 'Invalid groupId filter' });
        }
        if (groupId === 'none' && assignmentId === undefined) {
          return reply.code(400).send({ error: 'assignmentId is required when filtering ungrouped users' });
        }

        const filters = { role, status, subjectId, assignmentId, groupId };

        const users = await User.findAll(filters);

        // Attach subject enrolments and group memberships in two batch queries
        const userIds = users.map((u) => u.id);
        let subjectRows = [];
        let membershipRows = [];
        if (userIds.length > 0) {
          [subjectRows, membershipRows] = await Promise.all([
            Subject.findForUsers(userIds),
            UserGroup.findMembershipsForUsers(userIds),
          ]);
        }
        const subjectsByUser = new Map();
        for (const row of subjectRows) {
          const { user_id: uid, ...subject } = row;
          if (!subjectsByUser.has(uid)) {
            subjectsByUser.set(uid, []);
          }
          subjectsByUser.get(uid).push(subject);
        }
        const membershipsByUser = new Map();
        for (const row of membershipRows) {
          const { user_id: uid, ...membership } = row;
          if (!membershipsByUser.has(uid)) {
            membershipsByUser.set(uid, []);
          }
          membershipsByUser.get(uid).push(membership);
        }
        const enriched = users.map((u) => ({
          ...u,
          subjects: subjectsByUser.get(u.id) || [],
          memberships: membershipsByUser.get(u.id) || [],
        }));

        return reply.send({ users: enriched });
      } catch (error) {
        logger.error('Get users error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to retrieve users' });
      }
    }
  );

  // Get user by ID
  fastify.get(
    '/users/:id',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
        // Self and admin always; a subject manager may only view users inside a
        // subject they manage.
        const userId = request.params.id;
        // Validate before the scope query: a malformed id reaching the uuid
        // comparison surfaces as a 500 instead of a 400.
        if (!validateUUID(userId)) {
          return reply.code(400).send({ error: 'Invalid ID format' });
        }
        if (request.user.id === userId || request.user.role === 'admin') {
          return;
        }
        if (
          request.user.role === 'subject_manager' &&
          (await Subject.filterUsersManagedBy(request.user.id, [userId])).has(userId)
        ) {
          return;
        }
        return reply.code(403).send({ error: 'Forbidden: Insufficient permissions' });
      },
    },
    async (request, reply) => {
      try {
        const userId = request.params.id;
        if (!validateUUID(userId)) {
          return reply.code(400).send({ error: 'Invalid ID format' });
        }
        const user = await User.findById(userId);

        if (!user) {
          return reply.code(404).send({ error: 'User not found' });
        }

        // Remove password hash from response and enrich with hierarchy data
        const { password_hash: _password_hash, ...userWithoutPassword } = user;
        let [subjects, memberships] = await Promise.all([
          Subject.findForUser(userId),
          UserGroup.findMembershipsForUser(userId),
        ]);
        // A manager sees only the part of the profile inside subjects they manage
        if (request.user.role !== 'admin' && request.user.id !== userId) {
          const managed = await Subject.findManagedBy(request.user.id);
          const managedSubjectIds = new Set(managed.map((s) => s.id));
          subjects = subjects.filter((s) => managedSubjectIds.has(s.id));
          memberships = memberships.filter((m) => managedSubjectIds.has(m.subject_id));
        }
        return reply.send({ user: { ...userWithoutPassword, subjects, memberships } });
      } catch (error) {
        logger.error('Get user error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to retrieve user' });
      }
    }
  );

  // Create new user (admin/subject_manager) — password is optional.
  // When no password is supplied the account is created as 'pending' and an
  // email is sent with a link for the user to set their own password.
  fastify.post(
    '/users',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
        const allowed = await fastify.requireSubjectManager(request, reply);
        if (!allowed) {
          return reply;
        }
      },
    },
    async (request, reply) => {
      try {
        const { data: body, error: validationError } = parseBody(createUserSchema, request.body);
        if (validationError) {
          return reply.code(400).send({ error: validationError });
        }

        const {
          username,
          email,
          firstName,
          lastName,
          studentId,
          role,
          subjectIds,
          assignmentId,
          groupId,
          managedSubjectIds,
        } = body;

        // Only admins can create admin or subject_manager users
        if ((role === 'admin' || role === 'subject_manager') && request.user.role !== 'admin') {
          return reply.code(403).send({ error: 'Only admins can create admin or subject manager users' });
        }

        // Get role ID by name lookup (needed to know the effective role)
        const effectiveRole = role || 'user';
        const roleRecord = await Role.findByName(effectiveRole);
        if (!roleRecord) {
          return reply.code(400).send({ error: `Invalid role: ${role}` });
        }
        const roleId = roleRecord.id;

        // studentId and subject/group placement only apply to regular users
        const isUserRole = effectiveRole === 'user';
        const effectiveStudentId = isUserRole ? studentId : undefined;

        // Regular users must be enrolled in at least one subject; optional
        // immediate group placement requires assignmentId within those subjects.
        if (isUserRole) {
          if (!Array.isArray(subjectIds) || subjectIds.length === 0) {
            return reply.code(400).send({ error: 'Subject is required' });
          }
          for (const sid of subjectIds) {
            const subject = await Subject.findById(sid);
            if (!subject) {
              return reply.code(404).send({ error: 'Subject not found' });
            }
            const manages = await fastify.assertManagesSubject(request, reply, sid);
            if (!manages) {
              return reply;
            }
          }
          if (groupId && !assignmentId) {
            return reply.code(400).send({ error: 'assignmentId is required when groupId is provided' });
          }
          if (assignmentId) {
            const assignment = await Assignment.findById(assignmentId);
            if (!assignment) {
              return reply.code(404).send({ error: 'Assignment not found' });
            }
            if (!subjectIds.includes(assignment.subject_id)) {
              return reply.code(400).send({ error: 'Assignment does not belong to the selected subjects' });
            }
          }
          if (groupId) {
            const group = await Group.findById(groupId);
            if (!group) {
              return reply.code(404).send({ error: 'Group not found' });
            }
            if (group.assignment_id !== assignmentId) {
              return reply.code(400).send({ error: 'Group does not belong to the selected assignment' });
            }
          }
        }

        // Subject managers may be given subjects to manage at creation time
        const subjectsToManage = effectiveRole === 'subject_manager' ? (managedSubjectIds ?? []) : [];
        for (const sid of subjectsToManage) {
          const subject = await Subject.findById(sid);
          if (!subject) {
            return reply.code(404).send({ error: 'Subject not found' });
          }
        }

        // Checked after the scope rules: the reply can name the owner of the email
        const emailOwner = await User.findByEmail(email);
        if (emailOwner) {
          const existingStudent = isUserRole && emailOwner.role_name === 'user' && describeStudent(emailOwner);
          return reply.code(409).send({ error: 'Email already exists', ...(existingStudent && { existingStudent }) });
        }
        const usernameOwner = await User.findByUsername(username);
        if (usernameOwner) {
          return reply.code(409).send({ error: 'Username already exists with a different email address' });
        }
        if (effectiveStudentId) {
          const studentIdOwner = await User.findByStudentId(effectiveStudentId);
          if (studentIdOwner) {
            return reply.code(409).send({ error: 'Student ID already exists' });
          }
        }

        // Always create user as pending — password must be set via the email link
        const audit = { actorId: request.user.id };
        const newUser = await User.create(
          {
            username,
            email,
            password: null,
            firstName,
            lastName,
            studentId: effectiveStudentId,
            roleId,
          },
          audit
        );

        const warnings = [];
        if (isUserRole) {
          for (const sid of subjectIds) {
            try {
              await Subject.addUsers(sid, [newUser.id], audit);
            } catch (enrolError) {
              // The account exists by now, so report it instead of failing the request
              logger.error('Enrolment failed after user creation', { err: enrolError.message });
              const reason = enrolError.statusCode ? enrolError.message : 'unexpected error';
              warnings.push(`User created but not added to one of the subjects: ${reason}`);
            }
          }
          if (groupId) {
            try {
              await UserGroup.assignUserToGroup(newUser.id, groupId, { replace: true }, audit);
            } catch (placementError) {
              // Don't fail the request — the user was created and enrolled successfully
              logger.error('Group placement failed after user creation', { err: placementError.message });
              // Only errors raised by our own rules carry a statusCode; others may expose internals
              const reason = placementError.statusCode ? placementError.message : 'unexpected error';
              warnings.push(`User created but group placement failed: ${reason}`);
            }
          }
        } else if (subjectsToManage.length > 0) {
          try {
            await Subject.addManagedSubjects(newUser.id, subjectsToManage, audit);
          } catch (scopeError) {
            // The account exists by now, so report it instead of failing the request
            logger.error('Setting managed subjects failed after user creation', { err: scopeError.message });
            const reason = scopeError.statusCode ? scopeError.message : 'unexpected error';
            warnings.push(`User created but not set as a manager of the chosen subjects: ${reason}`);
          }
        }

        // Only admins can suppress the setup email; subject managers always trigger it
        const shouldSendEmail = request.user?.role === 'admin' ? body.sendSetupEmail !== false : true;
        if (shouldSendEmail) {
          let delivered = false;
          try {
            const tokenRecord = await PasswordResetToken.create(newUser.id, 'setup', 24, audit);
            delivered = await sendPasswordSetupEmail(newUser, tokenRecord.token);
          } catch (emailError) {
            logger.error('Failed to send setup email', { err: emailError.message });
            // Don't fail the request — user was created successfully
          }
          if (!delivered) {
            warnings.push('User created but the setup email was not sent');
          }
        }

        const response = {
          message: 'User created successfully',
          user: {
            id: newUser.id,
            username: newUser.username,
            email: newUser.email,
            status: newUser.status,
            studentId: newUser.student_id,
          },
        };
        if (warnings.length > 0) {
          response.warning = warnings.join('. ');
        }
        return reply.code(201).send(response);
      } catch (error) {
        const conflict = uniqueViolationMessage(error);
        if (conflict) {
          return reply.code(409).send({ error: conflict });
        }
        logger.error('Create user error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to create user' });
      }
    }
  );

  // Update user's group placement for one assignment (admin, or a manager of its
  // subject). groupId null removes the placement in expectedGroupId.
  fastify.put(
    '/users/:id/group',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
      },
    },
    async (request, reply) => {
      try {
        const userId = request.params.id;
        if (!validateUUID(userId)) {
          return reply.code(400).send({ error: 'Invalid ID format' });
        }

        const { data: body, error: validationError } = parseBody(updateUserGroupSchema, request.body);
        if (validationError) {
          return reply.code(400).send({ error: validationError });
        }

        // Verify user exists
        const user = await User.findById(userId);
        if (!user) {
          return reply.code(404).send({ error: 'User not found' });
        }

        // Role guard, then subject-scoped guard (admin always passes both)
        const allowed = await fastify.requireSubjectManager(request, reply);
        if (!allowed) {
          return reply;
        }
        const assignment = await Assignment.findById(body.assignmentId);
        if (!assignment) {
          return reply.code(404).send({ error: 'Assignment not found' });
        }
        const managesOk = await fastify.assertManagesSubject(request, reply, assignment.subject_id);
        if (!managesOk) {
          return reply;
        }

        if (body.groupId === null) {
          const removed = await UserGroup.removeFromGroup(userId, body.assignmentId, body.expectedGroupId, {
            actorId: request.user.id,
          });
          if (!removed) {
            return reply
              .code(409)
              .send({ error: 'The user is no longer in this group. Refresh the page and try again.' });
          }
          return reply.send({
            message: 'User removed from group',
            user: {
              id: user.id,
              username: user.username,
              assignmentId: body.assignmentId,
              groupId: null,
            },
          });
        }

        const group = await Group.findById(body.groupId);
        if (!group) {
          return reply.code(404).send({ error: 'Group not found' });
        }
        if (group.assignment_id !== body.assignmentId) {
          return reply.code(400).send({ error: 'Group does not belong to the selected assignment' });
        }

        // Atomic placement — enforces the regular user role and subject membership
        // (403), capacity (409) and existence (404) under row-level locks.
        await UserGroup.assignUserToGroup(userId, body.groupId, { replace: true }, { actorId: request.user.id });

        return reply.send({
          message: 'User group updated successfully',
          user: {
            id: user.id,
            username: user.username,
            assignmentId: body.assignmentId,
            groupId: body.groupId,
          },
        });
      } catch (error) {
        if (error.statusCode && error.statusCode < 500) {
          return reply.code(error.statusCode).send({ error: error.message });
        }
        logger.error('Update user group error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to update user group' });
      }
    }
  );

  // Update user (admins can edit any user; everyone else only their own profile).
  // One account serves all of a student's subjects, so the manager of one must not change it.
  fastify.put(
    '/users/:id',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
        const userId = request.params.id;
        if (!validateUUID(userId)) {
          return reply.code(400).send({ error: 'Invalid ID format' });
        }
        const isAdmin = request.user.role === 'admin';
        const isSelfEdit = request.user.id === userId;

        if (!isAdmin && !isSelfEdit) {
          return reply.code(403).send({ error: 'Forbidden: You can only edit your own profile' });
        }

        // Get the target user to check their role
        const targetUser = await User.findById(userId);
        if (!targetUser) {
          return reply.code(404).send({ error: 'User not found' });
        }

        // Attach to request so the handler can reuse it without a second DB call
        request.targetUser = targetUser;
      },
    },
    async (request, reply) => {
      try {
        const userId = request.params.id;
        const { data: body, error: validationError } = parseBody(updateUserSchema, request.body);
        if (validationError) {
          return reply.code(400).send({ error: validationError });
        }

        const { email, firstName, lastName, studentId, role, enabled, username } = body;

        // Reuse the user already fetched in preHandler (M3)
        const user = request.targetUser;
        if (!user) {
          return reply.code(404).send({ error: 'User not found' });
        }

        // Prevent username changes
        if (username !== undefined && username !== user.username) {
          return reply.code(400).send({ error: 'Username cannot be changed' });
        }

        // Prevent disabling or changing role of the built-in admin user
        if (user.username === BUILTIN_ADMIN_USERNAME) {
          if (enabled === false) {
            return reply.code(400).send({ error: 'Cannot disable the built-in admin account' });
          }
          if (role !== undefined && role !== user.role_name) {
            return reply.code(400).send({ error: 'Cannot change role of the built-in admin account' });
          }
        }

        const isAdmin = request.user.role === 'admin';

        // Only admins may enable or disable accounts — explicit reject for everyone else
        if (enabled !== undefined && !isAdmin) {
          return reply.code(403).send({ error: 'Only admins can enable or disable accounts' });
        }

        // Password resets and group imports rely on the email, so only admins may change it.
        // Resending the current one is fine: older pages still include it.
        if (!isAdmin && email !== undefined && email !== user.email?.toLowerCase()) {
          return reply.code(403).send({ error: 'Only admins can change an email address' });
        }

        const updates = { firstName, lastName, ...(isAdmin ? { email } : {}) };

        // Only include studentId for regular users
        if (user.role_name === 'user' && studentId !== undefined) {
          updates.studentId = studentId;
        }

        if (isAdmin) {
          // Resolve role name to roleId if provided and changed
          if (role !== undefined && role !== user.role_name) {
            const roleRecord = await Role.findByName(role);
            if (!roleRecord) {
              return reply.code(400).send({ error: `Invalid role: ${role}` });
            }
            updates.roleId = roleRecord.id;
          }
        }

        // Admins can enable/disable users; sync status accordingly
        if (isAdmin && enabled !== undefined) {
          updates.enabled = enabled;
          if (enabled === false) {
            updates.status = 'inactive';
          } else if (enabled === true && user.status === 'inactive') {
            updates.status = 'active';
          }
        }

        const updatedUser = await User.update(userId, updates, { actorId: request.user.id });

        if (!updatedUser) {
          return reply.code(404).send({ error: 'User not found' });
        }

        const { password_hash: _ph, ...safeUser } = updatedUser;
        return reply.send({
          message: 'User updated successfully',
          user: safeUser,
        });
      } catch (error) {
        const conflict = uniqueViolationMessage(error);
        if (conflict) {
          return reply.code(409).send({ error: conflict });
        }
        if (error.statusCode && error.statusCode < 500) {
          return reply.code(error.statusCode).send({ error: error.message });
        }
        logger.error('Update user error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to update user' });
      }
    }
  );

  // Change password (only the current logged-in user can change their own password)
  // Rate-limited to prevent brute-force of the current-password check (fixes code scanning alert #10)
  fastify.put(
    '/users/:id/password',
    {
      config: {
        rateLimit: {
          max: isDev ? 500 : 10,
          timeWindow: '15 minutes',
        },
      },
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
        const userId = request.params.id;
        if (!validateUUID(userId)) {
          return reply.code(400).send({ error: 'Invalid ID format' });
        }
        // Only allow users to change their own password
        if (request.user.id !== userId) {
          return reply.code(403).send({ error: 'Forbidden: You can only change your own password' });
        }
      },
    },
    async (request, reply) => {
      try {
        const userId = request.params.id;
        const { data: body, error: validationError } = parseBody(changePasswordSchema, request.body);
        if (validationError) {
          return reply.code(400).send({ error: validationError });
        }
        const { currentPassword, newPassword } = body;

        const user = await User.findById(userId);
        if (!user) {
          return reply.code(404).send({ error: 'User not found' });
        }

        // All users must verify their current password before changing it
        const userWithPassword = await User.findByUsername(user.username);
        const valid = await User.verifyPassword(currentPassword, userWithPassword.password_hash);
        if (!valid) {
          return reply.code(401).send({ error: 'Current password is incorrect' });
        }

        const updated = await User.updatePassword(userId, newPassword, { actorId: request.user.id });
        if (!updated) {
          return reply.code(404).send({ error: 'User not found' });
        }

        return reply.send({ message: 'Password updated successfully' });
      } catch (error) {
        logger.error('Change password error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to change password' });
      }
    }
  );

  // Delete user (admin only)
  fastify.delete(
    '/users/:id',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
        const allowed = await fastify.requireAdmin(request, reply);
        if (!allowed) {
          return reply;
        }
      },
    },
    async (request, reply) => {
      try {
        const userId = request.params.id;
        if (!validateUUID(userId)) {
          return reply.code(400).send({ error: 'Invalid ID format' });
        }

        // Prevent deleting yourself
        if (userId === request.user.id) {
          return reply.code(400).send({ error: 'Cannot delete your own account' });
        }

        // The built-in admin is the recovery account; PUT already refuses to
        // disable or demote it, so deletion must be refused too.
        const target = await User.findById(userId);
        if (!target) {
          return reply.code(404).send({ error: 'User not found' });
        }
        if (target.username === BUILTIN_ADMIN_USERNAME) {
          return reply.code(400).send({ error: 'Cannot delete the built-in admin account' });
        }

        const deletedUser = await User.delete(userId, { actorId: request.user.id });

        if (!deletedUser) {
          return reply.code(404).send({ error: 'User not found' });
        }

        return reply.send({ message: 'User deleted successfully' });
      } catch (error) {
        if (error.statusCode && error.statusCode < 500) {
          return reply.code(error.statusCode).send({ error: error.message });
        }
        logger.error('Delete user error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to delete user' });
      }
    }
  );

  // Bulk delete users (admin only)
  fastify.delete(
    '/users/bulk',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
        const allowed = await fastify.requireAdmin(request, reply);
        if (!allowed) {
          return reply;
        }
      },
    },
    async (request, reply) => {
      try {
        const { ids } = request.body || {};

        if (!Array.isArray(ids) || ids.length === 0 || ids.length > 2000) {
          return reply.code(400).send({ error: 'ids must be a non-empty array of up to 2000 items' });
        }

        const invalidIds = ids.filter((id) => !validateUUID(id));
        if (invalidIds.length > 0) {
          return reply.code(400).send({ error: 'One or more IDs have an invalid format' });
        }

        const uniqueIds = [...new Set(ids)];
        if (uniqueIds.includes(request.user.id)) {
          return reply.code(400).send({ error: 'Cannot delete your own account' });
        }

        const targets = await User.findByIds(uniqueIds);
        if (targets.some((u) => u.username === BUILTIN_ADMIN_USERNAME)) {
          return reply.code(400).send({ error: 'Cannot delete the built-in admin account' });
        }

        const deleted = await User.bulkDelete(uniqueIds, { actorId: request.user.id });
        return reply.send({ message: 'Users deleted successfully', deleted });
      } catch (error) {
        if (error.statusCode && error.statusCode < 500) {
          return reply.code(error.statusCode).send({ error: error.message });
        }
        logger.error('Bulk delete users error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to delete users' });
      }
    }
  );

  // Bulk import users from CSV (admin/subject_manager only)
  fastify.post(
    '/users/import',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
        const allowed = await fastify.requireSubjectManager(request, reply);
        if (!allowed) {
          return reply;
        }
      },
    },
    async (request, reply) => {
      try {
        const {
          users: usersToImport,
          conflictAction = 'skip',
          replaceStudentIds = false,
          clearMissingNames = false,
          sendSetupEmail = false,
          subjectId,
        } = request.body || {};

        if (!subjectId || !validateUUID(subjectId)) {
          return reply.code(400).send({ error: 'Subject is required' });
        }
        if (conflictAction !== 'skip' && conflictAction !== 'overwrite') {
          return reply.code(400).send({ error: "Invalid 'conflictAction'. Allowed values are 'skip' or 'overwrite'." });
        }
        if (typeof replaceStudentIds !== 'boolean') {
          return reply.code(400).send({ error: "'replaceStudentIds' must be a boolean." });
        }
        if (typeof clearMissingNames !== 'boolean') {
          return reply.code(400).send({ error: "'clearMissingNames' must be a boolean." });
        }
        if (typeof sendSetupEmail !== 'boolean') {
          return reply.code(400).send({ error: "'sendSetupEmail' must be a boolean." });
        }

        if (!Array.isArray(usersToImport) || usersToImport.length === 0) {
          return reply.code(400).send({ error: 'No users to import' });
        }

        if (usersToImport.length > MAX_IMPORT_SIZE) {
          return reply.code(400).send({ error: `Import exceeds maximum of ${MAX_IMPORT_SIZE} rows` });
        }

        const subject = await Subject.findById(subjectId);
        if (!subject) {
          return reply.code(404).send({ error: 'Subject not found' });
        }

        const manages = await fastify.assertManagesSubject(request, reply, subjectId);
        if (!manages) {
          return reply;
        }

        // Same rule as PUT /users/:id: only admins may change someone else's account
        if (conflictAction === 'overwrite' && request.user.role !== 'admin') {
          return reply.code(403).send({ error: 'Forbidden: Only admins can overwrite existing accounts' });
        }

        const roleRecord = await Role.findByName('user');
        if (!roleRecord) {
          return reply.code(500).send({ error: 'User role not found' });
        }

        const audit = { actorId: request.user.id, source: 'import' };
        let imported = 0;
        const errors = [];
        // Accounts that were created but whose setup email was not delivered
        const emailErrors = [];
        // Created or overwritten accounts
        const importedUserIds = [];
        // Existing accounts kept as they are ('skip')
        const keptUserIds = [];

        // First pass: parse all rows and collect unique keys for batch lookup
        const parsedRows = [];
        for (let rowNum = 1; rowNum <= usersToImport.length; rowNum++) {
          const rawRow = usersToImport[rowNum - 1];
          const parseResult = importUserRowSchema.safeParse(rawRow);
          if (!parseResult.success) {
            // rawRow may be null or a scalar; read labels defensively
            const row = typeof rawRow === 'object' && rawRow !== null ? rawRow : {};
            const rawUsername = typeof row.username === 'string' ? row.username.slice(0, 100) : '';
            const rawEmail = typeof row.email === 'string' ? row.email.slice(0, 255) : '';
            const rowLabel = sanitize(rawUsername || rawEmail) || `row ${rowNum}`;
            errors.push({ row: rowNum, identifier: rowLabel, reason: 'Missing or invalid required fields' });
            parsedRows.push(null);
            continue;
          }
          parsedRows.push({ rowNum, ...parseResult.data });
        }

        // Batch lookups — 3 queries regardless of import size
        const validParsedRows = parsedRows.filter(Boolean);
        const allUsernames = [...new Set(validParsedRows.map((r) => r.username.toLowerCase()))];
        const allEmails = [...new Set(validParsedRows.map((r) => r.email))];
        const allStudentIds = [...new Set(validParsedRows.filter((r) => r.studentId).map((r) => r.studentId))];

        const [usernameRows, emailRows, studentIdRows] = await Promise.all([
          User.findByUsernames(allUsernames),
          User.findByEmails(allEmails),
          User.findByStudentIds(allStudentIds),
        ]);

        const usernameMap = new Map(usernameRows.map((u) => [u.username.toLowerCase(), u]));
        const emailMap = new Map(emailRows.map((u) => [u.email, u]));
        const studentIdMap = new Map(studentIdRows.map((u) => [u.student_id, u]));

        // Enrolment lets a subject manager view the account. For a student outside
        // their subjects, the row must also have the right email, not just a username.
        const isSubjectManager = request.user.role === 'subject_manager';
        const inScopeIds = isSubjectManager
          ? await Subject.filterUsersManagedBy(
              request.user.id,
              usernameRows.map((u) => u.id)
            )
          : new Set();

        // Second pass: process rows using in-memory maps; update maps after each write
        // for within-batch duplicate detection
        for (const parsed of parsedRows) {
          if (!parsed) {
            continue; // validation error already recorded in first pass
          }

          const { rowNum, username, email, firstName, lastName, studentId } = parsed;
          const rowLabel = username || email || `row ${rowNum}`;

          try {
            const existing = usernameMap.get(username.toLowerCase());

            if (existing) {
              if (existing.role_name === 'admin' || existing.role_name === 'subject_manager') {
                errors.push({
                  row: rowNum,
                  identifier: rowLabel,
                  reason: 'Cannot import admin or subject manager account',
                });
                continue;
              }
              if (isSubjectManager && !inScopeIds.has(existing.id) && existing.email.toLowerCase() !== email) {
                errors.push({
                  row: rowNum,
                  identifier: rowLabel,
                  reason: 'Username already exists with a different email address',
                });
                continue;
              }
              if (conflictAction === 'skip') {
                keptUserIds.push(existing.id);
                continue;
              }
              // Check if email would conflict with a different user
              const emailOwner = emailMap.get(email);
              if (emailOwner && emailOwner.id !== existing.id) {
                errors.push({
                  row: rowNum,
                  identifier: rowLabel,
                  reason: 'Email already in use by another user',
                });
                continue;
              }
              // Check if student ID would conflict with a different user
              if (replaceStudentIds && studentId) {
                const sidOwner = studentIdMap.get(studentId);
                if (sidOwner && sidOwner.id !== existing.id) {
                  errors.push({
                    row: rowNum,
                    identifier: rowLabel,
                    reason: 'Student ID already in use by another user',
                  });
                  continue;
                }
              }
              // When confirmed, an ID missing from the file is removed: the system should not keep it
              const newStudentId = replaceStudentIds ? studentId || null : existing.student_id;
              // User.update leaves undefined fields alone, so the saved name stays
              const missingName = clearMissingNames ? MISSING_NAME : undefined;
              await User.update(
                existing.id,
                {
                  email,
                  firstName: firstName || missingName,
                  lastName: lastName || missingName,
                  ...(replaceStudentIds ? { studentId: newStudentId } : {}),
                },
                audit
              );
              // Keep maps in sync so subsequent rows in the same batch see current state
              const updatedEntry = {
                ...existing,
                email,
                student_id: newStudentId,
              };
              usernameMap.set(username.toLowerCase(), updatedEntry);
              if (existing.email !== email) {
                emailMap.delete(existing.email);
                emailMap.set(email, updatedEntry);
              }
              if (existing.student_id !== newStudentId) {
                if (existing.student_id) {
                  studentIdMap.delete(existing.student_id);
                }
                if (newStudentId) {
                  studentIdMap.set(newStudentId, updatedEntry);
                }
              }
              importedUserIds.push(existing.id);
              imported++;
              continue;
            }

            // New user — check email and student ID uniqueness using maps
            const emailOwner = emailMap.get(email);
            if (emailOwner) {
              errors.push({
                row: rowNum,
                identifier: rowLabel,
                reason: 'Email already in use by another user',
              });
              continue;
            }
            if (studentId) {
              const sidOwner = studentIdMap.get(studentId);
              if (sidOwner) {
                errors.push({
                  row: rowNum,
                  identifier: rowLabel,
                  reason: 'Student ID already in use by another user',
                });
                continue;
              }
            }

            const newUser = await User.create(
              {
                username,
                email,
                password: null,
                firstName: firstName || MISSING_NAME,
                lastName: lastName || MISSING_NAME,
                studentId: studentId || null,
                roleId: roleRecord.id,
              },
              audit
            );

            // Keep maps in sync for within-batch duplicate detection
            const newEntry = { ...newUser, role_name: roleRecord.name };
            usernameMap.set(username.toLowerCase(), newEntry);
            emailMap.set(email, newEntry);
            if (studentId) {
              studentIdMap.set(studentId, newEntry);
            }
            importedUserIds.push(newUser.id);

            if (sendSetupEmail) {
              let reason = 'Email not sent: SMTP is not configured';
              let delivered = false;
              try {
                const tokenRecord = await PasswordResetToken.create(newUser.id, 'setup', 24, audit);
                delivered = await sendPasswordSetupEmail(newUser, tokenRecord.token);
              } catch (emailError) {
                logger.error('Failed to send setup email', { err: emailError.message });
                reason = 'Failed to send email';
              }
              if (!delivered) {
                emailErrors.push({ row: rowNum, identifier: rowLabel, reason });
              }
            }

            imported++;
          } catch (rowError) {
            const reason = rowError.code === '23505' ? 'Duplicate entry' : 'Processing failed';
            errors.push({ row: rowNum, identifier: rowLabel, reason });
          }
        }

        // Enrolled separately so the response can say how many existing students joined
        const importedMembers = await Subject.addUsers(subjectId, importedUserIds, audit);
        // A repeated row for a new student must not count that student as skipped too
        const importedIds = new Set(importedUserIds);
        const keptMembers = await Subject.addUsers(
          subjectId,
          keptUserIds.filter((id) => !importedIds.has(id)),
          audit
        );

        errors.sort((a, b) => a.row - b.row);
        return reply.send({
          imported,
          enrolled: keptMembers.added,
          skipped: keptMembers.alreadyEnrolled + keptMembers.suspended,
          suspended: importedMembers.suspended + keptMembers.suspended,
          errors,
          emailErrors,
        });
      } catch (error) {
        // Only adding the students to the subject gets here; the rows handle their own errors
        if (error.statusCode && error.statusCode < 500) {
          return reply.code(error.statusCode).send({
            error: `Import stopped while adding students to the subject: ${error.message}. Accounts already created or updated were kept.`,
          });
        }
        logger.error('Import error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Import failed' });
      }
    }
  );

  // Send setup email to pending users (admin/subject_manager only)
  fastify.post(
    '/users/send-setup-emails',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
        const allowed = await fastify.requireSubjectManager(request, reply);
        if (!allowed) {
          return reply;
        }
      },
    },
    async (request, reply) => {
      try {
        // Housekeeping: purge expired / used tokens
        await PasswordResetToken.deleteExpired();

        const { userIds } = request.body || {};
        const isSubjectManager = request.user.role === 'subject_manager';
        const idsInManagedSubjects = (users) =>
          Subject.filterUsersManagedBy(
            request.user.id,
            users.map((u) => u.id)
          );

        // If userIds provided, send only to those; otherwise send to all pending users
        let targets;
        if (Array.isArray(userIds) && userIds.length > 0) {
          if (userIds.length > 500) {
            return reply.code(400).send({ error: 'Cannot send more than 500 setup emails per request' });
          }
          const invalidIds = userIds.filter((id) => !validateUUID(id));
          if (invalidIds.length > 0) {
            return reply.code(400).send({ error: 'One or more user IDs have an invalid format' });
          }
          const found = await User.findByIds(userIds);
          if (isSubjectManager) {
            // Every explicit target must be in scope — reject before any email is sent
            const inScope = await idsInManagedSubjects(found);
            if (found.some((u) => !inScope.has(u.id))) {
              return reply.code(403).send({ error: 'Forbidden: user is not in a subject you manage' });
            }
          }
          targets = found.filter((u) => u.status === 'pending');
        } else {
          const all = await User.findAll({ status: 'pending' });
          if (isSubjectManager) {
            const inScope = await idsInManagedSubjects(all);
            targets = all.filter((u) => inScope.has(u.id));
          } else {
            targets = all;
          }
        }

        let sent = 0;
        const errors = [];
        for (const u of targets) {
          try {
            const tokenRecord = await PasswordResetToken.create(u.id, 'setup', 24, { actorId: request.user.id });
            // Only count real deliveries: with SMTP unconfigured nothing is sent,
            // and reporting success would leave accounts unreachable but "done".
            const delivered = await sendPasswordSetupEmail(u, tokenRecord.token);
            if (delivered) {
              sent++;
            } else {
              errors.push({ userId: u.id, username: u.username, reason: 'Email not sent: SMTP is not configured' });
            }
          } catch (emailError) {
            logger.error('Failed to send setup email', { username: u.username, err: emailError.message });
            errors.push({ userId: u.id, username: u.username, reason: 'Failed to send email' });
          }
        }

        return reply.send({ sent, errors });
      } catch (error) {
        logger.error('Send setup emails error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to send setup emails' });
      }
    }
  );
}

module.exports = usersRoutes;
