const fp = require('fastify-plugin');
const Subject = require('../models/Subject');

async function rbacPlugin(fastify, _options) {
  // Decorate fastify with RBAC helpers
  fastify.decorate('checkRole', async (request, reply, requiredRoles) => {
    if (!request.user) {
      reply.code(401).send({ error: 'Unauthorized' });
      return false;
    }

    const userRole = request.user.role;
    // Admin always has access; otherwise check if user's role is in the allowed list
    if (userRole !== 'admin' && !requiredRoles.includes(userRole)) {
      reply.code(403).send({ error: 'Forbidden: Insufficient permissions' });
      return false;
    }

    return true;
  });

  // Helper to check if user is admin
  fastify.decorate('requireAdmin', async (request, reply) => {
    return fastify.checkRole(request, reply, ['admin']);
  });

  // Helper to check if user is subject_manager or admin
  fastify.decorate('requireSubjectManager', async (request, reply) => {
    return fastify.checkRole(request, reply, ['subject_manager', 'admin']);
  });

  // Scoped check: admin always passes; a subject_manager passes only for
  // subjects they manage (subject_managers table). Everyone else is 403.
  fastify.decorate('assertManagesSubject', async (request, reply, subjectId) => {
    if (!request.user) {
      reply.code(401).send({ error: 'Unauthorized' });
      return false;
    }

    if (request.user.role === 'admin') {
      return true;
    }

    if (request.user.role === 'subject_manager' && (await Subject.isManager(subjectId, request.user.id))) {
      return true;
    }

    reply.code(403).send({ error: 'Forbidden: You do not manage this subject' });
    return false;
  });
}

module.exports = fp(rbacPlugin);
