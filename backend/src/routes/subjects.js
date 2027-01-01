const Subject = require('../models/Subject');
const Assignment = require('../models/Assignment');
const User = require('../models/User');
const UserGroup = require('../models/UserGroup');
const {
  parseBody,
  createSubjectSchema,
  updateSubjectSchema,
  addSubjectUsersSchema,
  setMemberEnabledSchema,
  setSubjectManagersSchema,
  validateUUID,
} = require('../utils/schemas');
const { logger } = require('../utils/logger');

/**
 * Plain-English summary of an enrolment attempt.
 *
 * Adding a suspended member is a no-op by design (re-enabling is a deliberate
 * action), so the message must say so instead of reporting a bare success the
 * operator would read as "done".
 */
function describeEnrolment({ added, alreadyEnrolled, suspended }) {
  const plural = (n) => (n === 1 ? 'user' : 'users');
  const parts = [];

  if (added > 0) {
    parts.push(`${added} ${plural(added)} added to subject`);
  }
  if (alreadyEnrolled > 0) {
    parts.push(`${alreadyEnrolled} ${plural(alreadyEnrolled)} already enrolled`);
  }
  if (suspended > 0) {
    parts.push(
      `${suspended} ${plural(suspended)} already enrolled but suspended — ` +
        `enable ${suspended === 1 ? 'them' : 'each of them'} to restore access`
    );
  }

  return parts.length > 0 ? `${parts.join('; ')}.` : 'No users to add.';
}

async function subjectsRoutes(fastify, _options) {
  // Get all subjects, scoped to the caller's role (any authenticated user)
  fastify.get(
    '/subjects',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
      },
    },
    async (request, reply) => {
      try {
        const rows = await Subject.findAll();
        const { role, id: userId } = request.user;

        let subjects;
        if (role === 'admin') {
          subjects = rows;
        } else if (role === 'subject_manager') {
          // Subjects they manage or are members of
          const [managed, memberOf] = await Promise.all([Subject.findManagedBy(userId), Subject.findForUser(userId)]);
          const allowedIds = new Set([...managed, ...memberOf].map((s) => s.id));
          subjects = rows.filter((s) => allowedIds.has(s.id));
        } else {
          const memberOf = await Subject.findForUser(userId);
          const allowedIds = new Set(memberOf.map((s) => s.id));
          subjects = rows.filter((s) => allowedIds.has(s.id));
        }

        return reply.send({ subjects });
      } catch (error) {
        logger.error('Get subjects error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to retrieve subjects' });
      }
    }
  );

  // Get subject by ID with its assignments (admin, subject member, or its manager)
  fastify.get(
    '/subjects/:id',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
      },
    },
    async (request, reply) => {
      try {
        const subjectId = request.params.id;
        if (!validateUUID(subjectId)) {
          return reply.code(400).send({ error: 'Invalid subject ID' });
        }

        const subject = await Subject.findById(subjectId);
        if (!subject) {
          return reply.code(404).send({ error: 'Subject not found' });
        }

        const { role, id: userId } = request.user;
        let allowed = role === 'admin';
        if (!allowed) {
          allowed = await Subject.isMember(subjectId, userId);
        }
        if (!allowed && role === 'subject_manager') {
          allowed = await Subject.isManager(subjectId, userId);
        }
        if (!allowed) {
          return reply.code(403).send({ error: 'Forbidden: You do not have access to this subject' });
        }

        const assignments = await Assignment.findAll({ subjectId });
        return reply.send({ subject, assignments });
      } catch (error) {
        logger.error('Get subject error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to retrieve subject' });
      }
    }
  );

  // Create subject (admin only)
  fastify.post(
    '/subjects',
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
        const { data: body, error: validationError } = parseBody(createSubjectSchema, request.body);
        if (validationError) {
          return reply.code(400).send({ error: validationError });
        }

        const existing = await Subject.findByName(body.name);
        if (existing) {
          return reply.code(409).send({ error: 'A subject with this name already exists' });
        }

        const subject = await Subject.create(body.name, { actorId: request.user.id });
        return reply.code(201).send({ message: 'Subject created successfully', subject });
      } catch (error) {
        // Migration 016 enforces case-insensitive names, so a concurrent create
        // loses the race here rather than at the application precheck.
        if (error.code === '23505') {
          return reply.code(409).send({ error: 'A subject with this name already exists' });
        }
        logger.error('Create subject error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to create subject' });
      }
    }
  );

  // Update subject (admin, or a manager of the subject)
  fastify.put(
    '/subjects/:id',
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
        const subjectId = request.params.id;
        if (!validateUUID(subjectId)) {
          return reply.code(400).send({ error: 'Invalid subject ID' });
        }

        const allowed = await fastify.assertManagesSubject(request, reply, subjectId);
        if (!allowed) {
          return reply;
        }

        const { data: body, error: validationError } = parseBody(updateSubjectSchema, request.body);
        if (validationError) {
          return reply.code(400).send({ error: validationError });
        }

        const subject = await Subject.findById(subjectId);
        if (!subject) {
          return reply.code(404).send({ error: 'Subject not found' });
        }

        if (body.name !== subject.name) {
          const duplicate = await Subject.findByName(body.name);
          if (duplicate && duplicate.id !== subjectId) {
            return reply.code(409).send({ error: 'A subject with this name already exists' });
          }
        }

        const updated = await Subject.update(subjectId, { name: body.name }, { actorId: request.user.id });
        if (!updated) {
          return reply.code(404).send({ error: 'Subject not found' });
        }
        return reply.send({ message: 'Subject updated successfully', subject: updated });
      } catch (error) {
        // Migration 016 enforces case-insensitive names, so a concurrent create
        // loses the race here rather than at the application precheck.
        if (error.code === '23505') {
          return reply.code(409).send({ error: 'A subject with this name already exists' });
        }
        logger.error('Update subject error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to update subject' });
      }
    }
  );

  // Delete subject (admin only) — DB cascades assignments/groups/memberships; users survive
  fastify.delete(
    '/subjects/:id',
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
        const subjectId = request.params.id;
        if (!validateUUID(subjectId)) {
          return reply.code(400).send({ error: 'Invalid subject ID' });
        }

        const subject = await Subject.findById(subjectId);
        if (!subject) {
          return reply.code(404).send({ error: 'Subject not found' });
        }

        await Subject.delete(subjectId, { actorId: request.user.id });
        return reply.send({ message: 'Subject deleted successfully' });
      } catch (error) {
        logger.error('Delete subject error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to delete subject' });
      }
    }
  );

  // Get subject members (admin, or its manager)
  fastify.get(
    '/subjects/:id/users',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
      },
    },
    async (request, reply) => {
      try {
        const subjectId = request.params.id;
        if (!validateUUID(subjectId)) {
          return reply.code(400).send({ error: 'Invalid subject ID' });
        }

        const subject = await Subject.findById(subjectId);
        if (!subject) {
          return reply.code(404).send({ error: 'Subject not found' });
        }

        const allowed = await fastify.assertManagesSubject(request, reply, subjectId);
        if (!allowed) {
          return reply;
        }

        const users = await Subject.getMembers(subjectId);

        // Attach each member's group memberships WITHIN this subject so the
        // members view can offer group unassignment.
        let membershipRows = [];
        if (users.length > 0) {
          membershipRows = await UserGroup.findMembershipsForUsers(users.map((u) => u.id));
        }
        const membershipsByUser = new Map();
        for (const row of membershipRows) {
          if (row.subject_id !== subjectId) {
            continue;
          }
          const { user_id: uid, ...membership } = row;
          if (!membershipsByUser.has(uid)) {
            membershipsByUser.set(uid, []);
          }
          membershipsByUser.get(uid).push(membership);
        }
        const enriched = users.map((u) => ({ ...u, memberships: membershipsByUser.get(u.id) || [] }));

        return reply.send({ users: enriched });
      } catch (error) {
        logger.error('Get subject members error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to retrieve subject members' });
      }
    }
  );

  // Add users to subject: admins by user ID, or one student by exact email (admin,
  // or its manager)
  fastify.post(
    '/subjects/:id/users',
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
        const subjectId = request.params.id;
        if (!validateUUID(subjectId)) {
          return reply.code(400).send({ error: 'Invalid subject ID' });
        }

        const { data: body, error: validationError } = parseBody(addSubjectUsersSchema, request.body);
        if (validationError) {
          return reply.code(400).send({ error: validationError });
        }

        const subject = await Subject.findById(subjectId);
        if (!subject) {
          return reply.code(404).send({ error: 'Subject not found' });
        }

        const manages = await fastify.assertManagesSubject(request, reply, subjectId);
        if (!manages) {
          return reply;
        }
        if (request.user.role !== 'admin' && !body.email) {
          return reply.code(403).send({ error: 'Forbidden: Only admins can add users by ID' });
        }

        let userIds = body.userIds;
        if (body.email) {
          // Same answer for a staff account, so this does not show who is staff
          const student = await User.findByEmail(body.email);
          if (student?.role_name !== 'user') {
            return reply.code(404).send({ error: 'No student account has this email' });
          }
          userIds = [student.id];
        } else {
          const found = await User.findByIds(userIds);
          const foundIds = new Set(found.map((u) => u.id));
          if (userIds.some((id) => !foundIds.has(id))) {
            return reply.code(400).send({ error: 'One or more users do not exist' });
          }
        }

        const result = await Subject.addUsers(subjectId, userIds, { actorId: request.user.id });
        return reply.send({ message: describeEnrolment(result), ...result });
      } catch (error) {
        if (error.statusCode && error.statusCode < 500) {
          return reply.code(error.statusCode).send({ error: error.message });
        }
        logger.error('Add subject users error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to add users to subject' });
      }
    }
  );

  // Enable or suspend a subject member (admin, or its manager) — suspension
  // transactionally removes the user's group memberships within the subject
  fastify.put(
    '/subjects/:id/users/:userId',
    {
      preHandler: async (request, reply) => {
        if (!request.user) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
      },
    },
    async (request, reply) => {
      try {
        const subjectId = request.params.id;
        const userId = request.params.userId;
        if (!validateUUID(subjectId)) {
          return reply.code(400).send({ error: 'Invalid subject ID' });
        }
        if (!validateUUID(userId)) {
          return reply.code(400).send({ error: 'Invalid user ID' });
        }

        const allowed = await fastify.assertManagesSubject(request, reply, subjectId);
        if (!allowed) {
          return reply;
        }

        const { data: body, error: validationError } = parseBody(setMemberEnabledSchema, request.body);
        if (validationError) {
          return reply.code(400).send({ error: validationError });
        }

        const subject = await Subject.findById(subjectId);
        if (!subject) {
          return reply.code(404).send({ error: 'Subject not found' });
        }

        const updated = await Subject.setMemberEnabled(
          subjectId,
          userId,
          body.enabled,
          { regularUsersOnly: request.user.role !== 'admin' },
          { actorId: request.user.id }
        );
        if (!updated) {
          return reply.code(404).send({ error: 'User is not a member of this subject' });
        }

        return reply.send({
          message: body.enabled ? 'Member enabled' : 'Member suspended',
          membershipEnabled: body.enabled,
        });
      } catch (error) {
        if (error.statusCode && error.statusCode < 500) {
          return reply.code(error.statusCode).send({ error: error.message });
        }
        logger.error('Set subject member enabled error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to update subject member' });
      }
    }
  );

  // Remove user from subject (admin, or a manager of the subject). The model also
  // removes the user's group memberships within the subject.
  fastify.delete(
    '/subjects/:id/users/:userId',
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
        const subjectId = request.params.id;
        const userId = request.params.userId;
        if (!validateUUID(subjectId)) {
          return reply.code(400).send({ error: 'Invalid subject ID' });
        }
        if (!validateUUID(userId)) {
          return reply.code(400).send({ error: 'Invalid user ID' });
        }

        const allowed = await fastify.assertManagesSubject(request, reply, subjectId);
        if (!allowed) {
          return reply;
        }

        const subject = await Subject.findById(subjectId);
        if (!subject) {
          return reply.code(404).send({ error: 'Subject not found' });
        }

        const removed = await Subject.removeUser(
          subjectId,
          userId,
          { regularUsersOnly: request.user.role !== 'admin' },
          { actorId: request.user.id }
        );
        if (!removed) {
          return reply.code(404).send({ error: 'User is not a member of this subject' });
        }

        return reply.send({ message: 'User removed from subject' });
      } catch (error) {
        if (error.statusCode && error.statusCode < 500) {
          return reply.code(error.statusCode).send({ error: error.message });
        }
        logger.error('Remove subject user error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to remove user from subject' });
      }
    }
  );

  // Get subject managers (admin only)
  fastify.get(
    '/subjects/:id/managers',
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
        const subjectId = request.params.id;
        if (!validateUUID(subjectId)) {
          return reply.code(400).send({ error: 'Invalid subject ID' });
        }

        const subject = await Subject.findById(subjectId);
        if (!subject) {
          return reply.code(404).send({ error: 'Subject not found' });
        }

        const managers = await Subject.getManagers(subjectId);
        return reply.send({ managers });
      } catch (error) {
        logger.error('Get subject managers error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to retrieve managers' });
      }
    }
  );

  // Replace subject managers (admin only)
  fastify.put(
    '/subjects/:id/managers',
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
        const subjectId = request.params.id;
        if (!validateUUID(subjectId)) {
          return reply.code(400).send({ error: 'Invalid subject ID' });
        }

        const { data: body, error: validationError } = parseBody(setSubjectManagersSchema, request.body);
        if (validationError) {
          return reply.code(400).send({ error: validationError });
        }

        // The model checks the subject, the users and their roles under its locks
        await Subject.setManagers(subjectId, body.userIds, { actorId: request.user.id });
        const managers = await Subject.getManagers(subjectId);
        return reply.send({ message: 'Subject managers updated successfully', managers });
      } catch (error) {
        if (error.statusCode && error.statusCode < 500) {
          return reply.code(error.statusCode).send({ error: error.message });
        }
        logger.error('Set subject managers error', { err: error.message, code: error.code });
        return reply.code(500).send({ error: 'Failed to update managers' });
      }
    }
  );
}

module.exports = subjectsRoutes;
