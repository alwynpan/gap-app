# Integration Tests

Comprehensive integration tests for the G.A.P. backend API. Tests use [Testcontainers](https://testcontainers.com/) to
spin up a real PostgreSQL container so they never touch the local dev database and can run cleanly in CI/CD.

## Running

```bash
# From the backend directory
npm run test:integration              # Run all integration tests
npm run test:integration:coverage     # Run with coverage report
```

> **Note:** Requires Docker to be running. The first run pulls `postgres:16-alpine` (~75 MB).

## Architecture

```
backend/
├── jest.integration.config.js              # Separate Jest config (no mocks, maxWorkers=1)
└── tests/integration/
    ├── setup/
    │   ├── globalSetup.js                  # Start PG container, run migrations, seed admin
    │   ├── globalTeardown.js               # Stop PG container, remove temp config file
    │   └── setupEnv.js                     # Set process.env from container config (runs before modules load)
    ├── helpers/
    │   ├── server.js                       # buildTestServer() / closeTestServer() helpers
    │   └── db.js                           # cleanDatabase(), createUser(), createSubject(), createAssignment(), createGroup({ assignmentId, ... }), addUserToSubject(), assignManager(), addUserToGroup(), loginAs(), getPool()
    ├── auth.test.js
    ├── users.test.js
    ├── groups.test.js
```

### Key design decisions

- **One container per Jest run** — started in `globalSetup`, shared across the API test files, stopped in
  `globalTeardown`. Faster than per-file containers.
- **Test isolation** — each `beforeEach` calls `cleanDatabase()` which empties every data table, including `audit_log`,
  but keeps the admin user. Roles are preserved.
- **No `.env` changes needed** — `setupEnv.js` sets `DB_*` env vars from the container's connection info before any
  modules load.
- **`NODE_ENV=development`** — required so the server's `isDev=true` branch applies, giving relaxed rate limits (5 000
  req/min) suitable for integration tests.
- **Non-UTC time zone** — `jest.integration.config.js` sets `TZ=Australia/Melbourne`. The database container runs in
  UTC. Tests fail if a stored timestamp loses its offset.

---

## Test Coverage

| Suite                 | Tests | Focus                                                                        |
| --------------------- | ----: | ---------------------------------------------------------------------------- |
| `users.test.js`       |   109 | User CRUD, SM subject scoping, bulk import/delete, setup emails              |
| `groups.test.js`      |    57 | Group CRUD, capacity, join/leave, per-assignment placement                   |
| `assignments.test.js` |    55 | Assignment CRUD, join lock, mapping import/export                            |
| `subjects.test.js`    |    68 | Subject CRUD, managers, enrolment, per-subject suspension, cascade deletion  |
| `auth.test.js`        |    34 | Login, registration, password reset, principal revocation                    |
| `migrations.test.js`  |    12 | Legacy pre-UUID database upgrade and convergence with a fresh install        |
| `concurrency.test.js` |    41 | Overlapping placements, deletions, admin and manager changes, password links |
| `audit.test.js`       |   101 | History of changes: one case per route that changes data, and clean-up       |
| `server.test.js`      |     1 | Health check used by the production Docker image                             |
| **Total**             |   478 |                                                                              |

Sections below detail selected suites; `subjects.test.js` and `assignments.test.js` follow the same table conventions.

### `auth.test.js` — 34 tests

| Endpoint                         | Scenario                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------- |
| `POST /api/auth/login`           | ✅ Valid admin credentials → 200 + token                                     |
|                                  | ✅ Wrong password → 401                                                      |
|                                  | ✅ Unknown username → 401                                                    |
|                                  | ✅ Missing username field → 400                                              |
|                                  | ✅ Disabled user → 401; the reason is given only with the correct password   |
|                                  | ✅ Pending user (no password set) → 401 with the general message             |
| `POST /api/auth/register`        | ✅ Creates pending user and reports that the setup email was not sent → 201  |
|                                  | ✅ Duplicate username → 409                                                  |
|                                  | ✅ Duplicate email → 409                                                     |
|                                  | ✅ Attempt to register as admin → 403                                        |
|                                  | ✅ Missing required fields → 400                                             |
| `POST /api/auth/logout`          | ✅ Always 200 (stateless JWT)                                                |
| `GET /api/auth/me`               | ✅ Valid token → 200, user in response                                       |
|                                  | ✅ No token → 401                                                            |
|                                  | ✅ Invalid token → 401                                                       |
|                                  | ✅ `password_hash` not exposed                                               |
| `GET /api/auth/config`           | ✅ Returns `registrationEnabled` flag                                        |
| `POST /api/auth/forgot-password` | ✅ Unknown email → 200 (no enumeration)                                      |
|                                  | ✅ Known email → 200 (creates token)                                         |
|                                  | ✅ Invalid email format → 400                                                |
| `POST /api/auth/set-password`    | ✅ Invalid token → 400                                                       |
|                                  | ✅ Missing fields → 400                                                      |
|                                  | ✅ End-to-end: register → create setup token → set-password → login succeeds |

---

### `users.test.js` — 109 tests

| Endpoint                      | Scenario                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------- |
| `GET /api/users`              | ✅ Admin can list users                                                      |
|                               | ✅ Subject manager → 403 (admin-only)                                        |
|                               | ✅ Regular user → 403                                                        |
|                               | ✅ No token → 401                                                            |
|                               | ✅ Filter by `role=admin`                                                    |
|                               | ✅ Invalid role filter → 400                                                 |
|                               | ✅ Filter by `status=active`                                                 |
|                               | ✅ Invalid status filter → 400                                               |
|                               | ✅ Combined filters (`role=user&status=active`)                              |
| `GET /api/users/:id`          | ✅ Admin gets any user                                                       |
|                               | ✅ Subject manager sees only data in subjects they manage                    |
|                               | ✅ User gets own profile                                                     |
|                               | ✅ User cannot get another user → 403                                        |
|                               | ✅ Non-existent user → 404                                                   |
|                               | ✅ Invalid UUID → 400                                                        |
|                               | ✅ `password_hash` not exposed                                               |
| `POST /api/users`             | ✅ Admin creates user (pending status)                                       |
|                               | ✅ Setup email not sent → user created, response has a warning               |
|                               | ✅ Admin creates subject_manager                                             |
|                               | ✅ Subject manager cannot create admin → 403                                 |
|                               | ✅ Regular user cannot create users → 403                                    |
|                               | ✅ Duplicate username → 409                                                  |
|                               | ✅ Duplicate email → 409                                                     |
|                               | ✅ Existing student → 409 names the account, only to staff of the subject    |
|                               | ✅ Non-existent group → 404                                                  |
|                               | ✅ Group at capacity → 201 with a warning                                    |
| `PUT /api/users/:id`          | ✅ Admin updates email                                                       |
|                               | ✅ Changing the role to staff removes all groups, keeps enrolments           |
|                               | ✅ Admin disables user                                                       |
|                               | ✅ Cannot disable built-in admin → 400                                       |
|                               | ✅ Subject manager cannot edit admins or students they manage → 403          |
|                               | ✅ Username change prevented → 400                                           |
|                               | ✅ Student or SM changing their own email → 403, nothing saved               |
| `PUT /api/users/:id/group`    | ✅ Admin assigns user to group                                               |
|                               | ✅ Admin removes user from group (null)                                      |
|                               | ✅ Removal that names an earlier group → 409, new placement kept             |
|                               | ✅ Admin or manager as target → 403; staff already in a group can be removed |
|                               | ✅ Missing groupId in body → 400                                             |
|                               | ✅ Regular user → 403                                                        |
| `PUT /api/users/:id/password` | ✅ User changes own password                                                 |
|                               | ✅ Wrong current password → 401                                              |
|                               | ✅ New password too short → 400                                              |
|                               | ✅ Cannot change another user's password → 403                               |
| `DELETE /api/users/:id`       | ✅ Admin deletes user                                                        |
|                               | ✅ Non-existent user → 404                                                   |
|                               | ✅ Cannot delete own account → 400                                           |
|                               | ✅ Regular user → 403                                                        |
| `DELETE /api/users/bulk`      | ✅ Admin bulk deletes                                                        |
|                               | ✅ Empty ids → 400                                                           |
|                               | ✅ Invalid UUIDs → 400                                                       |
|                               | ✅ Own ID in list → 400                                                      |
| `POST /api/users/import`      | ✅ Admin imports new users                                                   |
|                               | ✅ Setup emails not sent → users imported, listed in `emailErrors`           |
|                               | ✅ conflictAction=skip enrols existing students, details unchanged           |
|                               | ✅ Suspended students are reported and stay suspended                        |
|                               | ✅ An email ignored by conflictAction=skip can be used by a new student      |
|                               | ✅ A new or existing student repeated in the payload is counted once         |
|                               | ✅ conflictAction=skip does not enrol staff accounts → error entry           |
|                               | ✅ SM can enrol any existing student, details unchanged                      |
|                               | ✅ SM row with the wrong email for an outside student → error entry          |
|                               | ✅ Overwrite existing (conflictAction=overwrite)                             |
|                               | ✅ Student IDs are replaced or removed only with replaceStudentIds=true      |
|                               | ✅ Missing names are replaced with '-' only with clearMissingNames=true      |
|                               | ✅ SM sending conflictAction=overwrite → 403, nothing imported               |
|                               | ✅ Cannot overwrite admin account                                            |
|                               | ✅ Subject manager can import users                                          |
|                               | ✅ Empty users array → 400                                                   |
|                               | ✅ Regular user → 403                                                        |

---

### `groups.test.js` — 57 tests

| Endpoint                     | Scenario                                                       |
| ---------------------------- | -------------------------------------------------------------- |
| `GET /api/groups/:id`        | ✅ Subject member gets the group with its member list          |
|                              | ✅ Admin and managing SM can view                              |
|                              | ✅ Non-member and non-managing SM → 403                        |
|                              | ✅ Non-existent → 404                                          |
|                              | ✅ Invalid UUID → 400                                          |
| `POST /api/groups`           | ✅ Admin creates a group, with maxMembers and disabled state   |
|                              | ✅ Managing SM creates a group; other SM → 403                 |
|                              | ✅ Regular user → 403                                          |
|                              | ✅ Duplicate name in the assignment → 409                      |
|                              | ✅ Same name in another assignment is allowed                  |
|                              | ✅ Missing name or assignmentId → 400                          |
|                              | ✅ Unknown assignment → 404                                    |
| `POST /api/groups/bulk`      | ✅ Admin and managing SM bulk create; other SM → 403           |
|                              | ✅ Empty array → 400                                           |
|                              | ✅ Duplicate names within batch → 400                          |
|                              | ✅ Name conflicts with existing group → 409                    |
|                              | ✅ Regular user → 403                                          |
| `PUT /api/groups/:id`        | ✅ Admin updates name and enabled state                        |
|                              | ✅ Managing SM can update; other SM → 403                      |
|                              | ✅ Rename to an existing name → 409                            |
|                              | ✅ maxMembers below current count → 400; equal is allowed      |
|                              | ✅ Non-existent → 404                                          |
| `DELETE /api/groups/:id`     | ✅ Admin deletes; memberships cascade, users survive           |
|                              | ✅ Managing SM can delete; other SM → 403                      |
|                              | ✅ Non-existent → 404                                          |
|                              | ✅ Regular user → 403                                          |
| `DELETE /api/groups/bulk`    | ✅ Admin and managing SM bulk delete                           |
|                              | ✅ SM list with a group of an unmanaged subject → 403          |
|                              | ✅ Empty ids or invalid UUIDs → 400                            |
|                              | ✅ Regular user → 403                                          |
| `POST /api/groups/:id/join`  | ✅ Subject member joins an enabled group                       |
|                              | ✅ Admin or manager → 403, also when enrolled                  |
|                              | ✅ Non-member of the subject → 403                             |
|                              | ✅ Account disabled after login → 401                          |
|                              | ✅ Disabled group → 400                                        |
|                              | ✅ Already in a group of the same assignment → 409             |
|                              | ✅ One group in each of two assignments is allowed             |
|                              | ✅ Group at capacity → 409                                     |
|                              | ✅ Non-existent group → 404                                    |
|                              | ✅ No token → 401; invalid UUID → 400                          |
|                              | ✅ Locked assignment blocks users and SMs of other assignments |
| `POST /api/groups/:id/leave` | ✅ User leaves group                                           |
|                              | ✅ Not a member of this group → 400                            |
|                              | ✅ Account disabled after login → 401                          |
|                              | ✅ Locked assignment → 403                                     |
|                              | ✅ Invalid UUID → 400                                          |
| `PUT /api/users/:id/group`   | ✅ Target user outside the subject → 403, also for admins      |
|                              | ✅ Admin moves a user to another group of the assignment       |

---

### `migrations.test.js` — 12 tests

Upgrades a real pre-hierarchy database rather than building the current schema. The rest of the suite starts from
`createSQL`, so it cannot catch a migration that only breaks when older objects are already present — which is how two
upgrade outages shipped (a UUID foreign key to a still-INTEGER `users.id`, and a role-seed collision with migration
001's rename). Uses its own throwaway containers, since it needs a database that does _not_ already have the schema.

| Scenario                         | Coverage                                                        |
| -------------------------------- | --------------------------------------------------------------- |
| Pre-UUID legacy upgrade          | ✅ Applies `createSQL` + 001–020 without failing                |
| Id conversion                    | ✅ `users.id` becomes UUID and every account survives           |
| Role rename                      | ✅ `team_manager` → `subject_manager`, no duplicate role        |
| Hierarchy creation               | ✅ All five hierarchy tables exist; `users.group_id` is gone    |
| Convergence with a fresh install | ✅ Identical columns, widths, defaults, constraints and indexes |
| Shipped column widths            | ✅ `username`/`email`/`student_id` keep their real widths       |
| Link expiry conversion           | ✅ Migration 018 reads zoneless expiry values as UTC            |
| Managers move to subjects        | ✅ Migration 019 gives each manager the subjects they worked in |
| Idempotency                      | ✅ Re-applying `createSQL` changes nothing                      |

---

### `audit.test.js` — 101 tests

`CASES` holds at least one request for each route that changes data. When you add such a route, add a case for it. If
you do not, the first test fails.

| Scenario                  | Coverage                                                                      |
| ------------------------- | ----------------------------------------------------------------------------- |
| Every changing route      | ✅ Has a case, unless it is in the `NOT_RECORDED` list                        |
| Each case                 | ✅ Writes exactly the expected rows: who, what, about whom, names and details |
|                           | ✅ Saves nothing when no history row can be written                           |
| Routes with several steps | ✅ When one step fails, the history matches the steps that were saved         |
| Request with no effect    | ✅ Writes no row                                                              |
| Not recorded              | ✅ Logins and forgot-password requests                                        |
| Personal data             | ✅ No name, email, student ID or password in a row                            |
| Deleted data              | ✅ Rows stay after the account or subject is deleted                          |
| Missing actor             | ✅ The change is refused                                                      |
| Clean-up                  | ✅ Deletes only rows older than two years                                     |

---

### Per-assignment join lock — covered in `assignments.test.js`

`config.test.js` was removed with the global `/api/config` endpoints; the lock is now a per-assignment flag.

| Endpoint                             | Coverage                                       |
| ------------------------------------ | ---------------------------------------------- |
| `PUT /api/assignments/:id/join-lock` | ✅ Admin locks and unlocks one assignment      |
|                                      | ✅ SM can lock assignments of their subject    |
|                                      | ✅ SM managing nothing is refused → 403        |
|                                      | ✅ Regular user is refused → 403               |
|                                      | ✅ Locking one assignment leaves siblings open |
|                                      | ✅ Rejects non-boolean joinLocked and bad UUID |
|                                      | ✅ 404 for unknown assignment                  |
|                                      | ✅ New assignments default to unlocked         |
