'use strict';

// Zod schemas for request body validation.
// Each string field schema sanitizes via DOMPurify transform before validation.
// Mirrors frontend/src/utils/schemas.js (ESM version).
const { z } = require('zod');
const { sanitize } = require('./sanitize');

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Validate that a string is a well-formed UUID (v4 format).
 */
function validateUUID(id) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/**
 * Parse and validate a request body against a Zod schema.
 * Returns { data, error } where error is the first error message string or null.
 */
function parseBody(schema, body) {
  const result = schema.safeParse(body);
  if (result.success) {
    return { data: result.data, error: null };
  }
  const firstError = result.error.issues[0]?.message || 'Validation failed';
  return { data: null, error: firstError };
}

// ── Sanitized string base ────────────────────────────────────────────────────

/** A string that is DOMPurify-sanitized before further validation. */
const sanitizedString = z.string({ invalid_type_error: 'Expected a string' }).transform(sanitize);

// ── Field-level schemas ──────────────────────────────────────────────────────

const USERNAME_RE = /^[a-zA-Z0-9_.-]+$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const usernameSchema = sanitizedString.pipe(
  z
    .string()
    .min(1, 'Username is required')
    .max(100, 'Username must be at most 100 characters')
    .regex(USERNAME_RE, 'Username may only contain letters, numbers, underscores, hyphens, and dots')
);

// Lowercased so one mailbox is one account: the DB enforces uniqueness on
// LOWER(email) (migration 015) and every lookup compares the canonical form.
const emailSchema = sanitizedString.pipe(
  z
    .string()
    .min(1, 'Email is required')
    .max(255, 'Email must be at most 255 characters')
    .regex(EMAIL_RE, 'Invalid email format')
    .transform((value) => value.toLowerCase())
);

// Password is never sanitized (would corrupt special characters users intentionally type)
const passwordSchema = z
  .string({ required_error: 'Password is required', invalid_type_error: 'Password is required' })
  .min(1, 'Password is required')
  .min(6, 'Password must be at least 6 characters')
  .max(255, 'Password must be at most 255 characters');

const newPasswordSchema = z
  .string({ required_error: 'New password is required', invalid_type_error: 'New password is required' })
  .min(1, 'New password is required')
  .min(6, 'New password must be at least 6 characters')
  .max(255, 'New password must be at most 255 characters');

/** Factory — returns a name schema using the given label in error messages. */
function nameSchema(label) {
  return sanitizedString.pipe(
    z.string().min(1, `${label} is required`).max(100, `${label} must be at most 100 characters`)
  );
}

// studentId is optional; empty string, null, and undefined all treated as absent
const studentIdSchema = z
  .union([z.literal(''), sanitizedString.pipe(z.string().max(50, 'Student ID must be at most 50 characters'))])
  .optional()
  .nullable()
  .transform((v) => v || undefined);

const groupNameSchema = sanitizedString.pipe(
  z.string().min(1, 'Group name is required').max(100, 'Group name must be at most 100 characters')
);

const subjectNameSchema = nameSchema('Subject name');
const assignmentNameSchema = nameSchema('Assignment name');

const uuidArraySchema = z.array(z.string().uuid('Invalid ID format'));

// ── Endpoint schemas ─────────────────────────────────────────────────────────

const ROLE_VALUES = /** @type {const} */ (['admin', 'assignment_manager', 'user']);

const registerSchema = z.object({
  username: usernameSchema,
  email: emailSchema,
  firstName: nameSchema('First name'),
  lastName: nameSchema('Last name'),
  studentId: studentIdSchema,
});

const loginSchema = z.object({
  username: sanitizedString.pipe(z.string().min(1, 'Username is required')),
  password: z.string().min(1, 'Password is required'),
});

const createUserSchema = z.object({
  username: usernameSchema,
  email: emailSchema,
  firstName: nameSchema('First name'),
  lastName: nameSchema('Last name'),
  studentId: studentIdSchema,
  role: z.enum(ROLE_VALUES).optional(),
  // role 'user': subjects to enrol in (required — enforced in the route),
  // plus optional immediate group placement (assignment ∈ subjectIds).
  subjectIds: uuidArraySchema.optional(),
  assignmentId: z.string().uuid().optional().nullable(),
  groupId: z.string().uuid().optional().nullable(),
  // role 'assignment_manager': assignments the new AM will manage.
  assignmentIds: uuidArraySchema.optional(),
  sendSetupEmail: z.boolean().optional(),
});

const updateUserSchema = z.object({
  email: emailSchema.optional(),
  firstName: nameSchema('First name').optional().nullable(),
  lastName: nameSchema('Last name').optional().nullable(),
  studentId: studentIdSchema,
  role: z.enum(ROLE_VALUES).optional(),
  enabled: z.boolean().optional(),
  username: usernameSchema.optional(),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: newPasswordSchema,
});

const importUserRowSchema = z
  .object({
    username: usernameSchema,
    email: emailSchema,
    // firstName and lastName are individually optional: missing/empty values are
    // allowed as long as at least one is provided. A missing name comes back as ''.
    firstName: z
      .preprocess(
        (v) => (v === null || v === undefined ? '' : String(v).trim()),
        z.string().max(100, 'First name must be at most 100 characters')
      )
      .transform(sanitize),
    lastName: z
      .preprocess(
        (v) => (v === null || v === undefined ? '' : String(v).trim()),
        z.string().max(100, 'Last name must be at most 100 characters')
      )
      .transform(sanitize),
    studentId: studentIdSchema,
  })
  .refine(({ firstName, lastName }) => firstName.length > 0 || lastName.length > 0, {
    message: 'At least one of first name or last name is required',
  });

const importGroupMappingRowSchema = z.object({
  email: emailSchema,
  groupName: groupNameSchema,
});

const createGroupSchema = z.object({
  assignmentId: z.string().uuid('Invalid assignment ID'),
  name: groupNameSchema,
  enabled: z.boolean().optional(),
  maxMembers: z.number().int().positive().optional().nullable(),
});

const createSubjectSchema = z.object({
  name: subjectNameSchema,
});

const updateSubjectSchema = z.object({
  name: subjectNameSchema,
});

const createAssignmentSchema = z.object({
  subjectId: z.string().uuid('Invalid subject ID'),
  name: assignmentNameSchema,
});

const updateAssignmentSchema = z.object({
  name: assignmentNameSchema,
});

const addSubjectUsersSchema = z
  .object({
    userIds: uuidArraySchema
      .min(1, 'At least one user is required')
      .max(2000, 'At most 2000 users per request')
      .optional(),
    email: emailSchema.optional(),
  })
  .refine(({ userIds, email }) => (userIds === undefined) !== (email === undefined), {
    message: 'Send either userIds or email',
  });

const setMemberEnabledSchema = z.object({
  enabled: z.boolean(),
});

const setJoinLockedSchema = z.object({
  joinLocked: z.boolean({
    required_error: 'joinLocked is required',
    invalid_type_error: 'joinLocked must be a boolean',
  }),
});

const setAssignmentManagersSchema = z.object({
  userIds: uuidArraySchema.max(2000, 'At most 2000 users per request'),
});

const updateUserGroupSchema = z
  .object({
    assignmentId: z.string().uuid('Invalid assignment ID'),
    groupId: z.string().uuid('Invalid group ID').nullable(),
    expectedGroupId: z.string().uuid('Invalid expected group ID').optional(),
  })
  .refine((body) => body.groupId !== null || body.expectedGroupId !== undefined, {
    message: 'expectedGroupId is required when removing a user from a group',
    path: ['expectedGroupId'],
  });

const updateGroupSchema = z.object({
  name: groupNameSchema.optional(),
  enabled: z.boolean().optional(),
  maxMembers: z.number().int().positive().optional().nullable(),
});

const BULK_CREATE_MAX = 2000;

const bulkCreateGroupItemSchema = z.object({
  name: groupNameSchema,
  enabled: z.boolean().optional(),
  maxMembers: z.number().int().positive().optional().nullable(),
});

const bulkCreateGroupsSchema = z.object({
  assignmentId: z.string().uuid('Invalid assignment ID'),
  groups: z
    .array(bulkCreateGroupItemSchema)
    .min(1, 'At least one group is required')
    .max(BULK_CREATE_MAX, `At most ${BULK_CREATE_MAX} groups per request`),
});

const forgotPasswordSchema = z.object({
  email: emailSchema,
});

const setPasswordSchema = z.object({
  token: sanitizedString.pipe(z.string().min(1, 'Token is required')),
  password: passwordSchema,
});

module.exports = {
  sanitize,
  parseBody,
  validateUUID,
  ROLE_VALUES,
  BULK_CREATE_MAX,
  bulkCreateGroupItemSchema,
  usernameSchema,
  emailSchema,
  passwordSchema,
  newPasswordSchema,
  nameSchema,
  studentIdSchema,
  groupNameSchema,
  registerSchema,
  loginSchema,
  createUserSchema,
  updateUserSchema,
  changePasswordSchema,
  importUserRowSchema,
  importGroupMappingRowSchema,
  createGroupSchema,
  updateGroupSchema,
  forgotPasswordSchema,
  setPasswordSchema,
  createSubjectSchema,
  updateSubjectSchema,
  createAssignmentSchema,
  updateAssignmentSchema,
  addSubjectUsersSchema,
  setMemberEnabledSchema,
  setAssignmentManagersSchema,
  setJoinLockedSchema,
  updateUserGroupSchema,
  bulkCreateGroupsSchema,
};
