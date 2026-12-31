'use strict';

/**
 * Legacy-upgrade tests.
 *
 * The rest of the integration suite builds the CURRENT schema and then applies
 * migrations to it, so it can never catch a migration that only breaks when
 * older objects are already present. Two real outages were shipped that way:
 * hierarchy tables with UUID foreign keys to a still-INTEGER `users.id`
 * (SQLSTATE 42804), and `createSQL` seeding a role name before migration 001
 * renames `team_manager` onto that name (SQLSTATE 23505).
 *
 * These tests use their own throwaway containers rather than the suite's shared
 * one, because they need a database that does NOT already have the schema.
 */

const { PostgreSqlContainer } = require('@testcontainers/postgresql');
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

const { createSQL } = require('../../src/db/schema');

const MIGRATIONS_DIR = path.join(__dirname, '../../src/db/migrations');

// The flat, pre-hierarchy schema as it shipped before migration 001: integer
// primary keys, a `team_manager` role, and group membership on users.group_id.
const LEGACY_SCHEMA = `
  CREATE TABLE roles (
    id SERIAL PRIMARY KEY, name VARCHAR(50) UNIQUE NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE groups (
    id SERIAL PRIMARY KEY, name VARCHAR(100) UNIQUE NOT NULL, enabled BOOLEAN DEFAULT true,
    max_members INTEGER DEFAULT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE users (
    id SERIAL PRIMARY KEY, username VARCHAR(100) UNIQUE NOT NULL, email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL, first_name VARCHAR(100), last_name VARCHAR(100),
    student_id VARCHAR(50) UNIQUE,
    role_id INTEGER REFERENCES roles(id) ON DELETE RESTRICT,
    group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL,
    enabled BOOLEAN DEFAULT true,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  INSERT INTO roles (name) VALUES ('admin'), ('team_manager'), ('user');
  INSERT INTO groups (name) VALUES ('Legacy Group A'), ('Legacy Group B');
  INSERT INTO users (username, email, password_hash, role_id, group_id) VALUES
    ('legacyadmin', 'la@example.com', 'x', 1, 1),
    ('legacytm',    'tm@example.com', 'x', 2, 1),
    ('legacystu',   'ls@example.com', 'x', 3, 2);
`;

/**
 * Applies createSQL then every pending migration, in the order src/db/migrate.js
 * uses. `before` stops at that migration, to build an older database.
 */
async function upgrade(client, { before } = {}) {
  await client.query(createSQL);
  const applied = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && !applied.has(f) && (!before || f < before))
    .sort();
  for (const file of files) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
  }
}

async function startDatabase() {
  const container = await new PostgreSqlContainer('postgres:15-alpine')
    .withDatabase('gap_db')
    .withUsername('gap_user')
    .withPassword('test_pw')
    .start();
  const pool = new Pool({
    host: container.getHost(),
    port: container.getPort(),
    database: 'gap_db',
    user: 'gap_user',
    password: 'test_pw',
  });
  return { container, pool };
}

const columnsOf = async (pool) =>
  (
    await pool.query(
      `SELECT table_name || '.' || column_name
                || ':' || udt_name
                || '(' || COALESCE(character_maximum_length::text, numeric_precision::text, '-') || ')'
                || ' null=' || is_nullable
                || ' default=' || COALESCE(column_default, '-') AS sig
       FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1`
    )
  ).rows.map((r) => r.sig);

/** Unique/primary-key/foreign-key constraints, so "indistinguishable" means it. */
const constraintsOf = async (pool) =>
  (
    await pool.query(
      `SELECT tc.table_name || ':' || tc.constraint_type || ':' ||
              COALESCE(string_agg(kcu.column_name, ',' ORDER BY kcu.ordinal_position), '-') AS sig
       FROM information_schema.table_constraints tc
       LEFT JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
       WHERE tc.table_schema = 'public' AND tc.constraint_type <> 'CHECK'
       GROUP BY tc.table_name, tc.constraint_type, tc.constraint_name
       ORDER BY 1`
    )
  ).rows.map((r) => r.sig);

const indexesOf = async (pool) =>
  (await pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`)).rows.map(
    (r) => r.indexname
  );

describe('Legacy database upgrade', () => {
  jest.setTimeout(180000);

  let legacy;
  let fresh;

  beforeAll(async () => {
    [legacy, fresh] = await Promise.all([startDatabase(), startDatabase()]);
    await legacy.pool.query(LEGACY_SCHEMA);
  });

  afterAll(async () => {
    await Promise.all(
      [legacy, fresh].filter(Boolean).map(async (db) => {
        await db.pool.end();
        await db.container.stop();
      })
    );
  });

  it('upgrades a pre-UUID legacy database without failing', async () => {
    await expect(upgrade(legacy.pool)).resolves.not.toThrow();
  });

  it('converts integer ids to UUID and keeps every account', async () => {
    const idType = (
      await legacy.pool.query(
        `SELECT data_type FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'id'`
      )
    ).rows[0].data_type;
    expect(idType).toBe('uuid');

    const { rows } = await legacy.pool.query(
      `SELECT username FROM users WHERE username LIKE 'legacy%' ORDER BY username`
    );
    expect(rows.map((r) => r.username)).toEqual(['legacyadmin', 'legacystu', 'legacytm']);
  });

  // Migrations 001 and 019 rename the role; createSQL must not have already
  // taken either name, or the rename collides on roles_name_key.
  it('renames team_manager to subject_manager without duplicating the role', async () => {
    const { rows } = await legacy.pool.query('SELECT name FROM roles ORDER BY name');
    expect(rows.map((r) => r.name)).toEqual(['admin', 'subject_manager', 'user']);

    const managed = await legacy.pool.query(
      `SELECT r.name FROM users u JOIN roles r ON r.id = u.role_id WHERE u.username = 'legacytm'`
    );
    expect(managed.rows[0].name).toBe('subject_manager');
  });

  it('creates the hierarchy tables and drops the legacy group column', async () => {
    const { rows } = await legacy.pool.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN ('subjects', 'assignments', 'user_subjects', 'user_groups', 'assignment_managers',
                            'subject_managers')
       ORDER BY table_name`
    );
    expect(rows.map((r) => r.table_name)).toEqual([
      'assignments',
      'subject_managers',
      'subjects',
      'user_groups',
      'user_subjects',
    ]);

    const legacyColumn = await legacy.pool.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'group_id'`
    );
    expect(legacyColumn.rows).toHaveLength(0);
  });

  // A migrated database and a brand-new one must be indistinguishable, or
  // behaviour silently diverges between upgraded and fresh deployments.
  it('converges to the same columns and indexes as a fresh install', async () => {
    await upgrade(fresh.pool);

    const [freshColumns, legacyColumns] = await Promise.all([columnsOf(fresh.pool), columnsOf(legacy.pool)]);
    // The legacy fixture carries no extra columns of its own, so these match exactly.
    expect(legacyColumns).toEqual(freshColumns);

    const [freshIndexes, legacyIndexes] = await Promise.all([indexesOf(fresh.pool), indexesOf(legacy.pool)]);
    expect(legacyIndexes).toEqual(freshIndexes);

    const [freshConstraints, legacyConstraints] = await Promise.all([
      constraintsOf(fresh.pool),
      constraintsOf(legacy.pool),
    ]);
    expect(legacyConstraints.sort()).toEqual(freshConstraints.sort());
  });

  // A width that survived the upgrade but not the fresh install would silently
  // reject values the product accepts. data_type alone cannot see that.
  it('keeps the shipped column widths after upgrading', async () => {
    const { rows } = await legacy.pool.query(
      `SELECT column_name, character_maximum_length AS len
       FROM information_schema.columns
       WHERE table_name = 'users' AND column_name IN ('username', 'email', 'student_id')
       ORDER BY column_name`
    );
    expect(rows).toEqual([
      { column_name: 'email', len: 255 },
      { column_name: 'student_id', len: 50 },
      { column_name: 'username', len: 100 },
    ]);
  });

  // The session zone differs from UTC to prove the conversion does not use it.
  it('interprets zoneless link expiries from before migration 018 as UTC', async () => {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, '018_password_token_expiry_timestamptz.sql'), 'utf8');
    const client = await legacy.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL TIME ZONE 'Australia/Melbourne'`);
      await client.query('ALTER TABLE password_reset_tokens ALTER COLUMN expires_at TYPE TIMESTAMP');
      await client.query(
        `INSERT INTO password_reset_tokens (user_id, token, expires_at)
         SELECT id, 'pre-018', '2026-01-15 09:00:00' FROM users WHERE username = 'legacystu'`
      );

      await client.query(sql);

      const { rows } = await client.query(`SELECT expires_at FROM password_reset_tokens WHERE token = 'pre-018'`);
      expect(rows[0].expires_at.toISOString()).toBe('2026-01-15T09:00:00.000Z');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('is idempotent when createSQL is applied a second time', async () => {
    const before = await columnsOf(legacy.pool);
    await expect(legacy.pool.query(createSQL)).resolves.toBeDefined();
    expect(await columnsOf(legacy.pool)).toEqual(before);
  });
});

describe('Migration 019: assignment managers become subject managers', () => {
  jest.setTimeout(180000);

  let db;

  const managersOf = async () =>
    (
      await db.pool.query(
        `SELECT u.username, s.name AS subject FROM subject_managers sm
         JOIN users u ON u.id = sm.user_id JOIN subjects s ON s.id = sm.subject_id
         ORDER BY u.username, s.name`
      )
    ).rows.map((r) => `${r.username}:${r.subject}`);

  beforeAll(async () => {
    db = await startDatabase();
    await db.pool.query(LEGACY_SCHEMA);
    await upgrade(db.pool, { before: '019' });
    await db.pool.query(`
      INSERT INTO users (username, email, first_name, last_name, role_id)
      SELECT name, name || '@example.com', name, name, (SELECT id FROM roles WHERE name = role)
      FROM (VALUES ('several', 'assignment_manager'), ('across', 'assignment_manager'),
                   ('none', 'assignment_manager'), ('demoted', 'user')) AS v(name, role);
      INSERT INTO subjects (name) VALUES ('Physics'), ('Chemistry'), ('Unmanaged');
      INSERT INTO assignments (subject_id, name)
      SELECT id, a FROM subjects, (VALUES ('A1'), ('A2')) AS v(a);
      INSERT INTO assignment_managers (user_id, assignment_id)
      SELECT u.id, a.id
      FROM (VALUES ('several', 'Physics', 'A1'), ('several', 'Physics', 'A2'),
                   ('across', 'Physics', 'A2'), ('across', 'Chemistry', 'A1'),
                   ('demoted', 'Chemistry', 'A1')) AS v(username, subject, assignment)
      JOIN users u ON u.username = v.username
      JOIN subjects s ON s.name = v.subject
      JOIN assignments a ON a.subject_id = s.id AND a.name = v.assignment;
    `);
    await upgrade(db.pool);
  });

  afterAll(async () => {
    await db?.pool.end();
    await db?.container.stop();
  });

  it('gives each manager the whole subject once, and nothing to a former manager', async () => {
    expect(await managersOf()).toEqual(['across:Chemistry', 'across:Physics', 'several:Physics']);
  });

  it('keeps every manager account in the renamed role', async () => {
    const { rows } = await db.pool.query(
      `SELECT u.username FROM users u JOIN roles r ON r.id = u.role_id
       WHERE r.name = 'subject_manager' ORDER BY u.username`
    );
    expect(rows.map((r) => r.username)).toEqual(['across', 'legacytm', 'none', 'several']);
  });

  // createSQL runs on every start, so it must not bring the old role or table back.
  it('stays converted after a restart', async () => {
    await upgrade(db.pool);

    const { rows: roles } = await db.pool.query('SELECT name FROM roles ORDER BY name');
    expect(roles.map((r) => r.name)).toEqual(['admin', 'subject_manager', 'user']);
    const { rows: old } = await db.pool.query(`SELECT to_regclass('public.assignment_managers') AS t`);
    expect(old[0].t).toBeNull();
    expect(await managersOf()).toHaveLength(3);
  });

  it('removes the manager row with its subject or its account', async () => {
    await db.pool.query(`DELETE FROM subjects WHERE name = 'Chemistry'`);
    await db.pool.query(`DELETE FROM users WHERE username = 'several'`);
    expect(await managersOf()).toEqual(['across:Physics']);
  });
});
