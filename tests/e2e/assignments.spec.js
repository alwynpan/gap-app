'use strict';

const { test, expect } = require('@playwright/test');
const { loginAs, loginAsAdmin, logout } = require('../helpers/auth');
const {
  cleanDatabase,
  createUser,
  createSubject,
  createHierarchy,
  addUserToSubject,
  assignManager,
} = require('../helpers/db');

test.describe('Assignments', () => {
  test.beforeEach(async () => {
    await cleanDatabase();
  });

  test.describe('Admin', () => {
    test.beforeEach(async ({ page }) => {
      await loginAsAdmin(page);
    });

    test('drilling into a subject shows its assignments', async ({ page }) => {
      const { subject } = await createHierarchy({ subjectName: 'Drill Subject', assignmentName: 'Existing A1' });
      await page.goto('/subjects');
      await page.locator('table tbody tr').filter({ hasText: 'Drill Subject' }).click();

      await expect(page).toHaveURL(new RegExp(`/subjects/${subject.id}`));
      await expect(page.getByText('Existing A1')).toBeVisible();
      await expect(page.getByText('Assignments in this subject')).toBeVisible();
    });

    test('shows the empty state for a subject with no assignments', async ({ page }) => {
      const subject = await createSubject({ name: 'Empty Subject' });
      await page.goto(`/subjects/${subject.id}`);
      await expect(page.getByText('No assignments yet')).toBeVisible();
    });

    test('can create an assignment in a subject', async ({ page }) => {
      const subject = await createSubject({ name: 'Create Subject' });
      await page.goto(`/subjects/${subject.id}`);

      await page.getByRole('button', { name: '+ Create Assignment' }).click();
      await expect(page.getByRole('heading', { name: 'Create New Assignment' })).toBeVisible();
      await page.getByPlaceholder('Enter assignment name').fill('Assignment One');
      await page.getByRole('button', { name: /^create$/i }).click();

      await expect(page.getByText('Assignment created successfully')).toBeVisible({ timeout: 5000 });
      await expect(page.getByText('Assignment One')).toBeVisible();
    });

    test('gives an existing manager account a subject to run', async ({ page }) => {
      await createUser({ username: 'am-later', email: 'am-later@test.com', role: 'subject_manager' });
      const { subject, assignment } = await createHierarchy({
        subjectName: 'Managed Subject',
        assignmentName: 'Managed A1',
      });
      await page.goto(`/subjects/${subject.id}`);

      await page.getByRole('button', { name: 'Managers', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Managers — Managed Subject' });
      await dialog.getByRole('checkbox', { name: /am-later/ }).check();
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(page.getByText('Subject managers updated successfully')).toBeVisible({ timeout: 5000 });

      // The dialog shows the stored list when it is opened again
      await page.getByRole('button', { name: 'Managers', exact: true }).click();
      await expect(dialog.getByRole('checkbox', { name: /am-later/ })).toBeChecked();
      await dialog.getByRole('button', { name: 'Cancel' }).click();

      // The manager can now reach the subject and run its groups
      await logout(page);
      await loginAs(page, 'am-later');
      await page.goto('/subjects');
      await page.locator('table tbody tr').filter({ hasText: 'Managed Subject' }).click();
      await page.locator('table tbody tr').filter({ hasText: 'Managed A1' }).click();
      await expect(page).toHaveURL(new RegExp(`/assignments/${assignment.id}`));
      await expect(page.getByRole('button', { name: '+ Create Group' })).toBeVisible();
    });

    test('shows an error when creating a duplicate assignment name in the same subject', async ({ page }) => {
      const { subject } = await createHierarchy({ subjectName: 'Dup Subject', assignmentName: 'Dup Assignment' });
      await page.goto(`/subjects/${subject.id}`);

      await page.getByRole('button', { name: '+ Create Assignment' }).click();
      await page.getByPlaceholder('Enter assignment name').fill('Dup Assignment');
      await page.getByRole('button', { name: /^create$/i }).click();

      await expect(page.getByText('An assignment with this name already exists in this subject')).toBeVisible();
    });

    test('the same assignment name is allowed in a different subject', async ({ page }) => {
      await createHierarchy({ subjectName: 'First Subject', assignmentName: 'Shared Assignment' });
      const other = await createSubject({ name: 'Second Subject' });

      await page.goto(`/subjects/${other.id}`);
      await page.getByRole('button', { name: '+ Create Assignment' }).click();
      await page.getByPlaceholder('Enter assignment name').fill('Shared Assignment');
      await page.getByRole('button', { name: /^create$/i }).click();

      await expect(page.getByText('Assignment created successfully')).toBeVisible({ timeout: 5000 });
      await expect(page.getByText('Shared Assignment')).toBeVisible();
    });

    test('clicking an assignment row opens the groups view with a breadcrumb', async ({ page }) => {
      const { subject, assignment } = await createHierarchy({
        subjectName: 'Crumb Subject',
        assignmentName: 'Crumb Assignment',
        groups: [{ name: 'Crumb Group' }],
      });
      await page.goto(`/subjects/${subject.id}`);
      await page.locator('table tbody tr').filter({ hasText: 'Crumb Assignment' }).click();

      await expect(page).toHaveURL(new RegExp(`/subjects/${subject.id}/assignments/${assignment.id}`));
      const breadcrumb = page.getByRole('navigation', { name: 'Breadcrumb' });
      await expect(breadcrumb).toContainText('Subjects');
      await expect(breadcrumb).toContainText('Crumb Subject');
      await expect(breadcrumb).toContainText('Crumb Assignment');
      await expect(page.getByText('Crumb Group')).toBeVisible();
    });

    test('breadcrumb links navigate back up the hierarchy', async ({ page }) => {
      const { subject, assignment } = await createHierarchy({
        subjectName: 'Back Subject',
        assignmentName: 'Back Assignment',
      });
      await page.goto(`/subjects/${subject.id}/assignments/${assignment.id}`);

      const breadcrumb = page.getByRole('navigation', { name: 'Breadcrumb' });
      await breadcrumb.getByRole('link', { name: 'Back Subject' }).click();
      await expect(page).toHaveURL(new RegExp(`/subjects/${subject.id}$`));

      await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Subjects' }).click();
      await expect(page).toHaveURL(/\/subjects$/);
    });
  });

  test.describe('Subject manager', () => {
    test('creates and deletes an assignment in a managed subject', async ({ page }) => {
      const am = await createUser({ username: 'am-assign', email: 'am-assign@test.com', role: 'subject_manager' });
      const { subject } = await createHierarchy({ subjectName: 'SM Subject', assignmentName: 'SM Assignment' });
      await assignManager(am.id, subject.id);

      await loginAs(page, 'am-assign');
      await page.goto(`/subjects/${subject.id}`);
      await expect(page.getByText('SM Assignment')).toBeVisible();
      // Only admins choose the managers
      await expect(page.getByRole('button', { name: 'Managers', exact: true })).toHaveCount(0);

      await page.getByRole('button', { name: '+ Create Assignment' }).click();
      await page.getByPlaceholder('Enter assignment name').fill('Made By Manager');
      await page.getByRole('button', { name: /^create$/i }).click();
      await expect(page.getByText('Assignment created successfully')).toBeVisible({ timeout: 5000 });

      const row = page.locator('table tbody tr').filter({ hasText: 'Made By Manager' });
      await row.getByRole('button', { name: 'Delete Assignment' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('textbox').fill('Made By Manager');
      await dialog.getByRole('button', { name: 'Continue' }).click();
      await dialog.getByRole('textbox').fill('delete');
      await dialog.getByRole('button', { name: /delete/i }).click();

      await expect(row).toHaveCount(0);
      await expect(page.getByText('SM Assignment')).toBeVisible();
    });

    test('cannot create or delete assignments in a subject they only belong to', async ({ page }) => {
      const am = await createUser({ username: 'am-assign', email: 'am-assign@test.com', role: 'subject_manager' });
      const { subject } = await createHierarchy({ subjectName: 'Joined Subject', assignmentName: 'Joined A1' });
      await addUserToSubject(am.id, subject.id);

      await loginAs(page, 'am-assign');
      await page.goto(`/subjects/${subject.id}`);

      await expect(page.getByText('Joined A1')).toBeVisible();
      await expect(page.getByRole('button', { name: '+ Create Assignment' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Delete Assignment' })).toHaveCount(0);
    });
  });
});
