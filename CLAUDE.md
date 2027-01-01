# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

G.A.P. (Group Assignment Portal) is a role-based access control system for managing student groups and assignments. This
is a pnpm workspace monorepo with three packages: backend, frontend, and e2e tests.

## Common Commands

### Install dependencies

```bash
pnpm install                 # Install all workspace dependencies from root
```

### Development

```bash
docker compose -f docker-compose.dev.yaml up -d   # Start all services (migrations run automatically)
pnpm --filter gap-backend dev                      # Backend dev server (port 3001) - manual setup
pnpm --filter gap-frontend dev                     # Frontend dev server (port 3000) - manual setup
```

### Database Migrations

```bash
pnpm --filter gap-backend migrate        # Create tables if needed, apply pending migrations (safe for existing data)
pnpm --filter gap-backend migrate:up     # Same as above (alias)
pnpm --filter gap-backend migrate:reset  # Full reset: DROP all tables, recreate schema, run all migrations (requires confirmation in production)
```

Incremental migrations live in `backend/src/db/migrations/` as numbered SQL files (e.g.
`001_rename_team_manager_to_assignment_manager.sql`). New schema changes should always be added as a new migration file.

### Testing

```bash
pnpm run test                                          # Run backend + frontend unit tests (from root)
pnpm --filter gap-backend test                         # Backend tests with coverage
pnpm --filter gap-backend test tests/unit/auth.test.js --coverage=false  # Single backend test file
pnpm --filter gap-frontend test                        # Frontend tests with coverage
pnpm --filter gap-frontend exec jest tests/unit/pages/Login.test.jsx  # Single frontend test
pnpm run test:integration                              # Backend integration tests (Testcontainers)
pnpm run test:e2e                                      # E2E tests (requires running services)
```

### Linting & Formatting

```bash
pnpm run lint                # Lint both backend and frontend
pnpm run format:check        # Check formatting for both
pnpm --filter gap-backend lint:fix      # Auto-fix backend lint issues
pnpm --filter gap-frontend lint:fix     # Auto-fix frontend lint issues
```

## Architecture

### Monorepo Structure (pnpm workspaces)

- Root `package.json` holds shared devDependencies (eslint, prettier, husky, lint-staged, plugins)
- Each package has only its own unique dependencies
- Single `pnpm-lock.yaml` at root; no per-package lockfiles
- `pnpm --filter <package-name>` to run scripts in specific packages

### Backend (Fastify, CommonJS)

- `backend/src/server.js` — App entry point, exports `buildServer()` for testing. Its global `preHandler` treats the JWT
  as identity only: it reloads the user on every request, rejects missing/disabled/inactive accounts
  (`request.user = null` → 401), and overrides `request.user.role` with the database role, so disable/demote/delete take
  effect at once instead of at token expiry.
- `backend/src/middleware/auth.js` — Fastify plugin: registers `@fastify/jwt`, provides `verifyToken` decorator
- `backend/src/middleware/rbac.js` — Fastify plugin: `checkRole` checks if user's role is in the allowed list (admin
  always passes); also provides `requireAdmin`, `requireSubjectManager` and `assertManagesSubject` helpers
- `backend/src/models/` — Data access layer (User, Subject, Assignment, Group, UserGroup, Role, PasswordResetToken,
  AuditLog) using raw SQL via `pg` pool
- `backend/src/routes/` — Route handlers registered as Fastify plugins (auth, users, subjects, assignments, groups)
- Data hierarchy: subjects → assignments → groups. Users enrol in subjects (`user_subjects` m2m); group membership is
  per assignment (`user_groups`, at most one group per user per assignment); manager scoping via `subject_managers` m2m.
  Group placement requires membership of the parent subject — enforced in `UserGroup.assignUserToGroup` for all callers,
  including admins.
- `backend/src/config/` — Environment config and database pool setup
- `backend/Dockerfile` — Production image (pnpm deploy multi-stage); `backend/Dockerfile.dev` — Dev image

### Docker Compose

- Uses `Dockerfile.dev` for both backend and frontend (dev servers with hot reload)
- Build context is repo root (needed for pnpm workspace files)
- Backend container runs `pnpm --filter gap-backend run migrate && pnpm --filter gap-backend run dev` on startup
- Source code is volume-mounted for live reloading
- Production Dockerfiles use `pnpm deploy --prod` to create standalone images without pnpm

### Frontend (React 19 + Vite, ESM)

- `frontend/src/context/AuthContext.jsx` — Global auth state (JWT token, user info, login/logout)
- `frontend/src/components/ProtectedRoute.jsx` — Route guard that checks auth and role
- `frontend/src/components/Modal.jsx` — Accessible dialog wrapper (role/aria-modal, initial focus, focus trap, Escape,
  focus restore) that every modal is built on
- `frontend/src/utils/api.js` — Axios instance; `registerSessionExpiryHandler` lets AuthProvider clear auth state on a
  401 from any authenticated request
- `frontend/src/pages/` — Page components (Login, Register, Dashboard, Users, Subjects, SubjectDetail, Groups)
- Routes: `/subjects`, `/subjects/:subjectId`, `/subjects/:subjectId/assignments/:assignmentId` (groups); `/groups`
  redirects to `/subjects`
- Uses `@` path alias mapped to `src/` (configured in vite and jest)

### Three-Tier Role System

- **Admin** — Full CRUD on subjects, assignments, groups, and users; enrols users in subjects. `GET /users` (and the
  frontend `/users` + `/users/import` routes) are admin-only.
- **Subject Manager** — Scoped via `subject_managers`: rename the subjects they manage; create/update/delete their
  assignments and groups; place members in every assignment; manage members (create, add by email, suspend/enable,
  remove, setup emails). Only admins create or delete subjects and choose managers. A subject manager cannot edit
  another user's account. `Subject.isManager` is the only scope check; there is none per assignment.
- **User** — View own profile/subjects; self join/leave one group per assignment within enrolled subjects (the parent
  assignment's join lock applies)

Only admins may change someone else's account. One account serves all of a student's subjects, and whoever owns its
email can reset its password, so `PUT /users/:id` and an overwrite import (`conflictAction: 'overwrite'`) return 403 to
subject managers; everyone can still edit their own profile, except that only admins can change an email, even their
own. An overwrite import changes student IDs only with `replaceStudentIds: true`, which also removes an ID missing from
the file (kept so admins can purge that personal data); a missing first or last name becomes `-` only with
`clearMissingNames: true`. `GET /users/:id` lets a subject manager view users in their managed subjects. Bulk import
enrols existing users with both `conflictAction` values, but when a subject manager imports a student from outside their
managed subjects, the row's email must match the account. `POST /subjects/:id/users` takes `userIds` (admin only) or one
exact `email` (also for that subject's managers); it gives the same 404 for an unknown email and a staff account.
`POST /users` returns 409 with `existingStudent` when the email belongs to a student, only after the subject scope
check, so the subject page can offer to add them.

Only users with the `user` role can be group members. `UserGroup.assignUserToGroup` enforces this for every caller, and
`User.update` deletes a user's group memberships when their role changes to a staff role, and their `subject_managers`
rows when they stop being a subject manager, so a later promotion starts without subjects. Staff already in a group can
still leave or be removed. `PUT /users/:id/group` with `groupId: null` requires `expectedGroupId` and returns 409 if the
user was moved, so a stale page cannot remove a newer placement.

Per-subject suspension (`user_subjects.enabled`, migration 014, `PUT /subjects/:id/users/:userId`): suspending deletes
the member's group memberships within that subject (not restored on re-enable); suspended members are hidden from their
own session (`/auth/me`) and treated as non-members by all scope checks, but staff still see them in
`GET /subjects/:id/users` with `membership_enabled: false`. Subject managers may suspend, re-enable or remove regular
users only; admins may also do this for staff.

Group joining is locked per assignment (`assignments.join_locked`, migration 017, `PUT /assignments/:id/join-lock`) —
admin or a manager of its subject only. This replaced a global `config` row that any manager could flip; the `config`
routes and model were removed with it. The lock exemption (staff placement, removal and leaving) is subject-scoped: a
manager of another subject obeys it like a student. Self-service join/leave re-reads the lock inside the write
transaction (`enforcePolicy`), so a lock committed mid-request still applies.

`POST /subjects/:id/users` never re-enables a suspended membership — re-enabling is a deliberate action — so it returns
a breakdown (`added` / `alreadyEnrolled` / `suspended`) and a message naming the suspended count rather than a bare
success.

Concurrency: `UserGroup.assignUserToGroup` locks the `assignments` row (FOR SHARE), then `users` (FOR SHARE, which also
holds off a role change; same order as a user deletion), then the `user_subjects` row, then the `groups` row, and only
then counts members in a _separate_ statement. Counting inside the locking SELECT reads the pre-lock snapshot, so two
concurrent joins both saw stale capacity and exceeded `max_members`. Other writers lock only part of this list, always
in the same order: `Subject.setMemberEnabled` and `Subject.removeUser` take `users` (subject-manager callers only) then
`user_subjects`, and `Group.updateWithCapacityCheck` takes only `groups`. `Subject.setManagers` takes the `subjects` row
(FOR UPDATE, so two replacements cannot merge), then `users` (FOR SHARE, so a chosen manager cannot lose the role
meanwhile), then the manager rows; `Subject.addManagedSubjects` follows the same order. `Assignment.create`,
`Group.bulkCreate` and `Subject.addUsers` first lock the parent rows (FOR KEY SHARE, as the foreign key check does), so
a parent deleted after the route's own check gives 404, or 400 for an account, instead of a foreign key error. Deletions
follow the full order: `subjects`, `assignments`, `users`, `user_subjects`, `groups`, `user_groups`, `subject_managers`.
They delete memberships, seats and manager rows themselves instead of leaving them to the cascade, which keeps that
order and gives the history exact counts.

History of changes (`audit_log`, migration 020): every change to an account, subject, assignment, group or membership
writes a row in the same transaction, so neither is saved without the other. A route with several steps (create a
student, enrol, place, send a link) still commits each step on its own, each with its own row. Only admins may ever read
it, and no endpoint returns it yet. Model methods that make a recorded change take `audit` as their **last** argument
(`{ actorId, source: 'import' }`; self-registration passes `{ selfRegistered: true }`), and `AuditLog.record` throws
when there is no actor. `PasswordResetToken` has two exceptions: `redeem` takes no `audit` because the owner of the link
is the actor, and `create` has an optional one and records nothing without it, so a route where staff send a link must
pass it. Rows name people by ID only and never hold personal data: an account update lists the changed fields, not their
values (only the role and the enabled flag keep theirs). A group update also keeps the new enabled flag and the old and
new member limit. Subject, assignment and group names are saved in the row, and the table has no foreign keys, so rows
outlive what they describe; record a deletion before deleting. A change that alters nothing writes no row. Deleting a
subject or assignment writes one row with counts; suspending or removing someone, changing their role, deleting their
account or deleting a group also writes one row per group or subject that someone loses, with the `cause`. Logins and
forgot-password requests are not recorded. `backend/src/services/auditCleanup.js` deletes rows older than two years when
the server starts and then once a day. `backend/tests/integration/audit.test.js` fails when a route that changes data
has no history case.

Identity is case-insensitive for both username (migration 012) and email (migration 015), with `LOWER()` unique indexes
and lowercasing at the Zod boundary. Migration 016 adds the same for subject/assignment/group names, which the models
already compared case-insensitively.

Login gives one general message (`LOGIN_FAILED_MESSAGE`) for every username/password mismatch, whatever the account
state. "Account is disabled" is shown only after the correct password; a pending account has no password, so it always
gets the generic answer.

Deleting subjects/assignments uses two-step typed confirmation in the UI; cascades assignments → groups → memberships,
never user accounts. The built-in `admin` account cannot be disabled, demoted, or deleted. `User.deleteMany` and
`User.update` share an advisory lock and refuse to delete, disable or demote the last enabled admin. Migration 013
destructively drops legacy flat groups and `users.group_id` (user accounts preserved).

### Testing Setup

- Backend unit tests: Jest with `node` environment, mocks in `backend/tests/setup.js`
- Frontend unit tests: Jest with `jsdom` + React Testing Library, Babel transform (not Vite)
- E2E tests: Playwright with Testcontainers, hits live API
- Coverage thresholds: 80% branches, 85% functions/lines/statements (both backend and frontend)

### Pre-commit Hooks

Husky runs `lint-staged` on commit (via `pnpm exec lint-staged`), which applies Prettier and ESLint fixes to staged
files. ESLint uses `--max-warnings 0` so any warning fails the lint.

### Key Environment Variables

- `JWT_SECRET` — Required, no default
- `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` — PostgreSQL connection
- `ADMIN_PASSWORD` — Set before running migrations (admin username is hardcoded as `admin`)
- `VITE_API_URL` — Frontend API base URL (default: `http://localhost:3001`)
