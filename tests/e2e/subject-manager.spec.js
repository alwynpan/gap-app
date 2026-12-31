'use strict';

const { test, expect } = require('@playwright/test');
const { loginAs, logout } = require('../helpers/auth');
const {
  cleanDatabase,
  createUser,
  createGroup,
  createHierarchy,
  addUserToSubject,
  assignUserToGroup,
  assignManager,
} = require('../helpers/db');

/**
 * Subject manager user management happens on the subject detail page
 * (Members section) — /users is admin-only and redirects SMs to the dashboard.
 */
test.describe('Subject Manager', () => {
  let am;
  let subject;
  let assignment;

  test.beforeEach(async ({ page }) => {
    await cleanDatabase();
    am = await createUser({ username: 'am1', email: 'am1@test.com', role: 'subject_manager' });
    ({ subject, assignment } = await createHierarchy({ subjectName: 'SM Subject', assignmentName: 'SM Assignment' }));
    await assignManager(am.id, subject.id);
    await loginAs(page, 'am1');
  });

  test('cannot open /users — redirected to dashboard', async ({ page }) => {
    await page.goto('/users');
    await expect(page).toHaveURL(/\/dashboard/);
    await expect(page.getByRole('heading', { name: 'Manage Users' })).not.toBeVisible();
  });

  test('cannot open /users/import — redirected to dashboard', async ({ page }) => {
    await page.goto('/users/import');
    await expect(page).toHaveURL(/\/dashboard/);
  });

  test('/groups redirects to /subjects for a subject manager', async ({ page }) => {
    await page.goto('/groups');
    await expect(page).toHaveURL(/\/subjects/);
  });

  test('sees the Members section on a managed subject page', async ({ page }) => {
    const target = await createUser({ username: 'targetuser', email: 'target@test.com' });
    await addUserToSubject(target.id, subject.id);

    await page.goto(`/subjects/${subject.id}`);

    await expect(page.getByRole('heading', { name: 'Members' })).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('Users enrolled in this subject')).toBeVisible();
    const row = page.locator('table tbody tr').filter({ hasText: 'targetuser' });
    await expect(row).toBeVisible();
    // "+ Add Existing User" is admin-only — not offered to an SM
    await expect(page.getByRole('button', { name: '+ Add Existing User' })).not.toBeVisible();
    await expect(page.getByRole('button', { name: '+ Create User' })).toBeVisible();
  });

  test('can suspend and re-enable a member from the subject page', async ({ page }) => {
    const target = await createUser({ username: 'suspendable', email: 'suspendable@test.com' });
    await addUserToSubject(target.id, subject.id);

    await page.goto(`/subjects/${subject.id}`);
    const row = page.locator('table tbody tr').filter({ hasText: 'suspendable' });
    await expect(row).toBeVisible({ timeout: 10000 });

    // Suspend via the confirmation modal
    await row.locator('button[aria-label="Suspend Member"]').click();
    await expect(page.getByRole('heading', { name: 'Suspend suspendable?' })).toBeVisible();
    await page.getByRole('button', { name: 'Suspend', exact: true }).click();
    await expect(page.getByText('Member suspended')).toBeVisible({ timeout: 5000 });
    await expect(row.getByText('Suspended', { exact: true })).toBeVisible();

    // Re-enable
    await row.locator('button[aria-label="Enable Member"]').click();
    await expect(page.getByText('Member enabled')).toBeVisible({ timeout: 5000 });
    await expect(row.getByText('Suspended', { exact: true })).not.toBeVisible();
  });

  test('can remove a student from the subject, which does not delete the account', async ({ page }) => {
    const target = await createUser({ username: 'removable', email: 'removable@test.com' });
    const group = await createGroup({ assignmentId: assignment.id, name: 'Removal Group' });
    await assignUserToGroup(target.username, group.id);

    await page.goto(`/subjects/${subject.id}`);
    const row = page.locator('table tbody tr').filter({ hasText: 'removable' });
    await row.getByRole('button', { name: 'Remove from Subject' }).click();
    const dialog = page.getByRole('dialog', { name: 'Remove removable?' });
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();

    await expect(page.getByText('Member removed from subject')).toBeVisible({ timeout: 5000 });
    await expect(row).toHaveCount(0);

    // The student can still log in, but has no subject
    await logout(page);
    await loginAs(page, 'removable');
    await expect(page.getByText('SM Subject')).toHaveCount(0);
    await expect(page.getByText('Removal Group')).toHaveCount(0);
  });

  test('can create a user in the managed subject via the Members section', async ({ page }) => {
    await page.goto(`/subjects/${subject.id}`);
    await expect(page.getByRole('heading', { name: 'Members' })).toBeVisible({ timeout: 10000 });

    await page.getByRole('button', { name: '+ Create User' }).click();
    await page.getByPlaceholder('Enter username').fill('amcreated');
    await page.getByPlaceholder('Enter email').fill('amcreated@test.com');
    await page.getByPlaceholder('Enter first name').fill('Am');
    await page.getByPlaceholder('Enter last name').fill('Created');
    await page.getByRole('button', { name: /^create$/i }).click();

    await expect(page.getByText('User created successfully')).toBeVisible({ timeout: 5000 });
    const row = page.locator('table tbody tr').filter({ hasText: 'amcreated' });
    await expect(row).toBeVisible();
    // Created without a password — the account awaits email setup
    await expect(row.getByText('Pending', { exact: true })).toBeVisible();
  });

  test('is asked to add the student when the typed email already has an account', async ({ page }) => {
    const { subject: other } = await createHierarchy({ subjectName: 'Other Subject', assignmentName: 'Other A' });
    const existing = await createUser({ username: 'slee', email: 'slee@test.com', firstName: 'Sam', lastName: 'Lee' });
    await addUserToSubject(existing.id, other.id);

    await page.goto(`/subjects/${subject.id}`);
    await page.getByRole('button', { name: '+ Create User' }).click();
    await page.getByPlaceholder('Enter username').fill('slee');
    await page.getByPlaceholder('Enter email').fill('SLee@test.com');
    await page.getByPlaceholder('Enter first name').fill('Typed');
    await page.getByPlaceholder('Enter last name').fill('Differently');
    await page.getByRole('button', { name: /^create$/i }).click();

    const dialog = page.getByRole('dialog', { name: 'Student already has an account' });
    await expect(dialog).toContainText('Sam Lee');
    await dialog.getByRole('button', { name: 'Add to subject' }).click();

    await expect(dialog).not.toBeVisible();
    const row = page.locator('table tbody tr').filter({ hasText: 'slee@test.com' });
    await expect(row).toBeVisible();
    // The account keeps its own name, not the one typed in the form
    await expect(row).toContainText('Sam Lee');
  });

  test('can assign a member to a group via the Members section Assign Group modal', async ({ page }) => {
    const assignee = await createUser({ username: 'assignee', email: 'assignee@test.com', role: 'user' });
    await addUserToSubject(assignee.id, subject.id);
    await createGroup({ assignmentId: assignment.id, name: 'AssignGroup' });

    await page.goto(`/subjects/${subject.id}`);
    const row = page.locator('table tbody tr').filter({ hasText: 'assignee' });
    await expect(row).toBeVisible({ timeout: 10000 });

    await row.locator('button[aria-label="Assign Group"]').click();

    // Cascade: Subject → Assignment → Group
    await page.getByLabel('Subject', { exact: true }).selectOption({ label: 'SM Subject' });
    await page.getByLabel('Assignment', { exact: true }).selectOption({ label: 'SM Assignment' });
    await page.getByLabel('Group', { exact: true }).selectOption({ label: 'AssignGroup' });
    await page.getByRole('button', { name: 'Assign', exact: true }).click();

    await expect(page.getByText('User group updated successfully')).toBeVisible({ timeout: 10000 });
  });
});
