'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { cleanDatabase, createUser, createSubject, createHierarchy, addUserToSubject, query } = require('../helpers/db');
const { loginAsAdmin } = require('../helpers/auth');

test.describe('Import Users', () => {
  test.beforeEach(async () => {
    await cleanDatabase();
    await createHierarchy({ subjectName: 'Import Subject', assignmentName: 'Import A1' });
  });

  test('upload CSV and import new users into the target subject', async ({ page }) => {
    const csvContent = 'username,email,firstName,lastName\nnewimport,newimport@test.com,Import,Test\n';
    const tmpPath = path.join(os.tmpdir(), `import-new-${Date.now()}.csv`);

    try {
      fs.writeFileSync(tmpPath, csvContent, 'utf8');
      await loginAsAdmin(page);
      await page.goto('/users/import');

      await page.locator('input[aria-label="Upload CSV file"]').setInputFiles(tmpPath);

      // Step 2: Map Columns — auto-detect maps headers matching field names exactly
      await expect(page.getByRole('button', { name: /preview import/i })).toBeVisible({ timeout: 10000 });
      await page.getByRole('button', { name: /preview import/i }).click();

      // Step 3: Preview — row should appear as "New"; the target subject is required
      await expect(page.getByText('New', { exact: true })).toBeVisible({ timeout: 10000 });
      await expect(page.getByRole('cell', { name: 'newimport', exact: true })).toBeVisible();
      await page.getByLabel(/target subject/i).selectOption({ label: 'Import Subject' });
      await page.getByRole('button', { name: /^import$/i }).click();

      // Step 4: Result
      await expect(page.getByText('Import Complete')).toBeVisible({ timeout: 10000 });
      await expect(page.getByText(/1 imported/)).toBeVisible();

      // Imported user is enrolled in the target subject (Subjects column on /users)
      await page.goto('/users');
      const row = page.locator('table tbody tr').filter({ hasText: 'newimport' });
      await expect(row.getByText('Import Subject')).toBeVisible({ timeout: 10000 });
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  });

  test('import without choosing a target subject shows an error', async ({ page }) => {
    const csvContent = 'username,email,firstName,lastName\nnosubjimport,nosubjimport@test.com,No,Subject\n';
    const tmpPath = path.join(os.tmpdir(), `import-nosubj-${Date.now()}.csv`);

    try {
      fs.writeFileSync(tmpPath, csvContent, 'utf8');
      await loginAsAdmin(page);
      await page.goto('/users/import');

      await page.locator('input[aria-label="Upload CSV file"]').setInputFiles(tmpPath);
      await expect(page.getByRole('button', { name: /preview import/i })).toBeVisible({ timeout: 10000 });
      await page.getByRole('button', { name: /preview import/i }).click();

      await expect(page.getByText('New', { exact: true })).toBeVisible({ timeout: 10000 });
      // Leave the Target subject select empty
      await page.getByRole('button', { name: /^import$/i }).click();

      await expect(page.getByText('Subject is required')).toBeVisible();
      // Still on the preview step — nothing was imported
      await expect(page.getByText('Import Complete')).not.toBeVisible();
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  });

  test('adds students who already have an account and keeps their details', async ({ page }) => {
    const student = await createUser({
      username: 'returning',
      email: 'returning@test.com',
      firstName: 'Real',
      lastName: 'Name',
      studentId: 'S900',
    });
    const otherSubject = await createSubject({ name: 'Other Subject' });
    await addUserToSubject(student.id, otherSubject.id);

    const csvContent = 'username,email,firstName,lastName\nreturning,returning@test.com,Changed,Changed\n';
    const tmpPath = path.join(os.tmpdir(), `import-returning-${Date.now()}.csv`);

    try {
      fs.writeFileSync(tmpPath, csvContent, 'utf8');
      await loginAsAdmin(page);
      await page.goto('/users/import');
      await page.locator('input[aria-label="Upload CSV file"]').setInputFiles(tmpPath);
      await page.getByRole('button', { name: /preview import/i }).click();
      await page.getByLabel(/target subject/i).selectOption({ label: 'Import Subject' });
      await page.getByRole('button', { name: /^import$/i }).click();

      await expect(page.getByText('0 imported · 1 existing added · 0 already in subject')).toBeVisible({
        timeout: 10000,
      });

      await page.goto('/users');
      const row = page.locator('table tbody tr').filter({ hasText: 'returning' });
      await expect(row.getByText('Import Subject')).toBeVisible({ timeout: 10000 });
      await expect(row.getByText('Other Subject')).toBeVisible();
      const [stored] = await query('SELECT first_name, last_name, student_id FROM users WHERE id = $1', [student.id]);
      expect(stored).toEqual({ first_name: 'Real', last_name: 'Name', student_id: 'S900' });
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  });

  test('preview shows an existing account for a duplicate username', async ({ page }) => {
    await createUser({ username: 'dupuser', email: 'dupuser@test.com' });

    // Different email to trigger the username conflict path (not an email conflict)
    const csvContent = 'username,email,firstName,lastName\ndupuser,dupuser-other@test.com,Dup,User\n';
    const tmpPath = path.join(os.tmpdir(), `import-dup-${Date.now()}.csv`);

    try {
      fs.writeFileSync(tmpPath, csvContent, 'utf8');
      await loginAsAdmin(page);
      await page.goto('/users/import');

      await page.locator('input[aria-label="Upload CSV file"]').setInputFiles(tmpPath);

      await expect(page.getByRole('button', { name: /preview import/i })).toBeVisible({ timeout: 10000 });
      await page.getByRole('button', { name: /preview import/i }).click();

      // By default the existing account keeps its details
      await expect(page.getByText('Existing – keep details')).toBeVisible({ timeout: 10000 });
      await expect(page.getByText('1 existing')).toBeVisible();
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  });

  test('overwrite conflict action imports existing user successfully', async ({ page }) => {
    await createUser({ username: 'existuser', email: 'existuser@test.com', firstName: 'Old', lastName: 'Name' });

    const csvContent = 'username,email,firstName,lastName\nexistuser,existuser@test.com,New,Updated\n';
    const tmpPath = path.join(os.tmpdir(), `import-overwrite-${Date.now()}.csv`);

    try {
      fs.writeFileSync(tmpPath, csvContent, 'utf8');
      await loginAsAdmin(page);
      await page.goto('/users/import');

      await page.locator('input[aria-label="Upload CSV file"]').setInputFiles(tmpPath);

      // Step 2: Map Columns
      await expect(page.getByRole('button', { name: /preview import/i })).toBeVisible({ timeout: 10000 });
      await page.getByRole('button', { name: /preview import/i }).click();

      // Step 3: Preview — existing accounts keep their details by default, change to "overwrite"
      await expect(page.getByText('Existing – keep details')).toBeVisible({ timeout: 10000 });
      await page.locator('input[type="radio"][value="overwrite"]').check();
      await expect(page.getByText('Existing – overwrite')).toBeVisible({ timeout: 10000 });

      await page.getByLabel(/target subject/i).selectOption({ label: 'Import Subject' });
      await page.getByRole('button', { name: /^import$/i }).click();

      // Step 4: Result
      await expect(page.getByText('Import Complete')).toBeVisible({ timeout: 10000 });
      await expect(page.getByText(/1 imported/)).toBeVisible();
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  });

  test('overwrite removes saved details missing from the file only after they are confirmed', async ({ page }) => {
    const student = await createUser({
      username: 'hasdetails',
      email: 'hasdetails@test.com',
      firstName: 'Old',
      lastName: 'Saved',
      studentId: 'S900',
    });
    const stored = async () =>
      (await query('SELECT first_name, last_name, student_id FROM users WHERE id = $1', [student.id]))[0];
    const file = {
      name: 'missing-details.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('username,email,firstName\nhasdetails,hasdetails@test.com,New\n'),
    };
    const overwrite = async ({ confirmRemoval }) => {
      await page.goto('/users/import');
      await page.locator('input[aria-label="Upload CSV file"]').setInputFiles(file);
      await page.getByRole('button', { name: /preview import/i }).click();
      await page.getByLabel(/target subject/i).selectOption({ label: 'Import Subject' });
      await page.getByRole('radio', { name: /overwrite/i }).check();
      if (confirmRemoval) {
        await page.getByRole('checkbox', { name: /replace student ids/i }).check();
        await expect(page.getByText(/1 student has no ID in this file/)).toBeVisible();
        await page.getByRole('checkbox', { name: /clear names missing from the file/i }).check();
        await expect(page.getByText(/1 student has a name missing in this file/)).toBeVisible();
      }
      await page.getByRole('button', { name: /^import$/i }).click();
      await expect(page.getByText('Import Complete')).toBeVisible({ timeout: 10000 });
    };

    await loginAsAdmin(page);
    await overwrite({ confirmRemoval: false });
    expect(await stored()).toEqual({ first_name: 'New', last_name: 'Saved', student_id: 'S900' });
    await overwrite({ confirmRemoval: true });
    expect(await stored()).toEqual({ first_name: 'New', last_name: '-', student_id: null });
  });

  test('preview shows invalid for rows with missing required fields', async ({ page }) => {
    // Row has username but no email — email is a required field
    const csvContent = 'username,email,firstName,lastName\nnoemail,,Missing,Email\n';
    const tmpPath = path.join(os.tmpdir(), `import-missing-${Date.now()}.csv`);

    try {
      fs.writeFileSync(tmpPath, csvContent, 'utf8');
      await loginAsAdmin(page);
      await page.goto('/users/import');

      await page.locator('input[aria-label="Upload CSV file"]').setInputFiles(tmpPath);

      await expect(page.getByRole('button', { name: /preview import/i })).toBeVisible({ timeout: 10000 });
      await page.getByRole('button', { name: /preview import/i }).click();

      // Row is marked invalid because email is missing
      await expect(page.getByText(/missing:/i)).toBeVisible({ timeout: 10000 });

      // The summary badge should indicate 1 invalid row
      await expect(page.getByText(/1 invalid/)).toBeVisible();

      // Import button is disabled when there are no importable rows
      await expect(page.getByRole('button', { name: /^import$/i })).toBeDisabled();
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  });
});
