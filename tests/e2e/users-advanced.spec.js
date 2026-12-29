'use strict';

const { test, expect } = require('@playwright/test');
const { cleanDatabase, createUser, createHierarchy, assignUserToGroup, query } = require('../helpers/db');
const { loginAsAdmin } = require('../helpers/auth');

test.describe('Users — Enable/Disable via Edit Modal', () => {
  test.beforeEach(async () => {
    await cleanDatabase();
  });

  test('admin can disable a user via the edit modal', async ({ page }) => {
    await createUser({ username: 'disabletest', email: 'disabletest@test.com', enabled: true });
    await loginAsAdmin(page);
    await page.goto('/users');

    const row = page.locator('table tbody tr').filter({ hasText: 'disabletest' });
    await row.locator('button[aria-label="Edit User Profile"]').click();
    // Use heading role to avoid strict mode with tooltip spans containing "Edit User"
    await expect(page.getByRole('heading', { name: 'Edit User' })).toBeVisible();

    const enabledCheckbox = page.locator('input[aria-label="Enabled"]');
    await enabledCheckbox.uncheck();

    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('User updated successfully')).toBeVisible({ timeout: 5000 });
    await expect(row.getByText('Inactive')).toBeVisible();
  });

  test('admin can re-enable a disabled user', async ({ page }) => {
    await createUser({ username: 'reenabletest', email: 'reenabletest@test.com', enabled: false });
    await loginAsAdmin(page);
    await page.goto('/users');

    const row = page.locator('table tbody tr').filter({ hasText: 'reenabletest' });
    await row.locator('button[aria-label="Edit User Profile"]').click();
    await expect(page.getByRole('heading', { name: 'Edit User' })).toBeVisible();

    const enabledCheckbox = page.locator('input[aria-label="Enabled"]');
    await enabledCheckbox.check();

    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('User updated successfully')).toBeVisible({ timeout: 5000 });

    await expect(row.getByText('Active')).toBeVisible();
  });

  test('admin can edit user first and last name', async ({ page }) => {
    await createUser({ username: 'editdetails', email: 'editdetails@test.com', firstName: 'Old', lastName: 'Name' });
    await loginAsAdmin(page);
    await page.goto('/users');

    const row = page.locator('table tbody tr').filter({ hasText: 'editdetails' });
    await row.locator('button[aria-label="Edit User Profile"]').click();
    await expect(page.getByRole('heading', { name: 'Edit User' })).toBeVisible();

    const firstNameInput = page.getByPlaceholder('First name');
    await firstNameInput.clear();
    await firstNameInput.fill('New');

    const lastNameInput = page.getByPlaceholder('Last name');
    await lastNameInput.clear();
    await lastNameInput.fill('Updated');

    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('User updated successfully')).toBeVisible({ timeout: 5000 });

    // Name column should reflect the change
    await expect(row.getByText('New Updated')).toBeVisible();
  });
});

test.describe('Users — Role Change via Edit Modal', () => {
  test.beforeEach(async () => {
    await cleanDatabase();
  });

  test('admin can change user role to assignment manager', async ({ page }) => {
    await createUser({ username: 'roleuser', email: 'roleuser@test.com', role: 'user' });
    await loginAsAdmin(page);
    await page.goto('/users');

    const row = page.locator('table tbody tr').filter({ hasText: 'roleuser' });
    await row.locator('button[aria-label="Edit User Profile"]').click();
    await expect(page.getByRole('heading', { name: 'Edit User' })).toBeVisible();

    // Change role dropdown to assignment_manager (scoped to the edit modal form)
    const roleSelect = page.locator('form').getByRole('combobox');
    await roleSelect.selectOption('assignment_manager');

    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('User updated successfully')).toBeVisible({ timeout: 5000 });

    // The role badge in the table should display "Assignment Manager"
    await expect(row.getByText('Assignment Manager')).toBeVisible({ timeout: 10000 });
  });
});

test.describe('Users — Manage Subjects', () => {
  test.beforeEach(async () => {
    await cleanDatabase();
  });

  test('admin removes a user from one subject; its group goes, the other subject stays', async ({ page }) => {
    const removed = await createHierarchy({ subjectName: 'Remove Me', groups: [{ name: 'Old Group' }] });
    const kept = await createHierarchy({ subjectName: 'Keep Me', groups: [{ name: 'Kept Group' }] });
    const student = await createUser({ username: 'movestudent', email: 'movestudent@test.com' });
    await assignUserToGroup('movestudent', removed.groups[0].id);
    await assignUserToGroup('movestudent', kept.groups[0].id);

    await loginAsAdmin(page);
    await page.goto('/users');
    // The user is listed once per subject, so either row opens the same modal
    const rows = page.getByRole('row').filter({ hasText: 'movestudent' });
    await rows.first().getByRole('button', { name: 'Manage Subjects' }).click();

    const dialog = page.getByRole('dialog', { name: /Manage Subjects/ });
    await dialog.getByRole('checkbox', { name: 'Remove Me' }).uncheck();
    await expect(dialog.getByText(/also removes the user's group memberships/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Subjects updated successfully')).toBeVisible();

    const subjects = await query('SELECT subject_id FROM user_subjects WHERE user_id = $1', [student.id]);
    expect(subjects).toEqual([{ subject_id: kept.subject.id }]);
    const groups = await query('SELECT group_id FROM user_groups WHERE user_id = $1', [student.id]);
    expect(groups).toEqual([{ group_id: kept.groups[0].id }]);
  });
});

test.describe('Delete User — constraints', () => {
  test.beforeEach(async () => {
    await cleanDatabase();
  });

  test('deleting a user removes them from the list', async ({ page }) => {
    await createUser({ username: 'todelete', email: 'todelete@test.com' });
    await loginAsAdmin(page);
    await page.goto('/users');

    const row = page.locator('table tbody tr').filter({ hasText: 'todelete' });
    await row.locator('button[aria-label="Delete User"]').click();
    await page.getByRole('button', { name: /Delete \d+ user/i }).click();

    await expect(page.locator('table tbody tr').filter({ hasText: 'todelete' })).not.toBeVisible();
  });

  test('admin row does not have a delete button', async ({ page }) => {
    await loginAsAdmin(page);
    await page.goto('/users');

    const adminRow = page.locator('table tbody tr').filter({ hasText: 'admin' });
    await expect(adminRow.locator('button[aria-label="Delete User"]')).not.toBeVisible();
  });
});
