import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import api from '@/utils/api';
import AssignmentManagersModal from '../../../src/components/AssignmentManagersModal.jsx';

jest.mock('@/utils/api');

const ASSIGNMENT = { id: 'a-1', name: 'Assignment 1' };

const ALICE = {
  id: 'am-1',
  username: 'alice',
  first_name: 'Alice',
  last_name: 'Lee',
  role_name: 'assignment_manager',
  enabled: true,
};
const BOB = { ...ALICE, id: 'am-2', username: 'bob', first_name: 'Bob', last_name: 'Ng', enabled: false };
const STUDENT = { ...ALICE, id: 'stu-1', username: 'stu', first_name: 'Stu', last_name: 'Dent', role_name: 'user' };

// Filters by role like GET /users does
const mockApi = ({ users = [ALICE, BOB, STUDENT], managers = [ALICE] } = {}) =>
  api.get.mockImplementation((url, { params: { role } = {} } = {}) =>
    Promise.resolve({
      data: url.endsWith('/managers') ? { managers } : { users: users.filter((u) => !role || u.role_name === role) },
    })
  );

const onClose = jest.fn();
const onSaved = jest.fn();

const renderModal = () =>
  render(
    <MemoryRouter>
      <AssignmentManagersModal assignment={ASSIGNMENT} onClose={onClose} onSaved={onSaved} />
    </MemoryRouter>
  );

const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }));

beforeEach(() => {
  jest.resetAllMocks();
  mockApi();
  api.put.mockResolvedValue({ data: {} });
});

describe('AssignmentManagersModal', () => {
  it('requests and lists only manager accounts, and ticks the current managers', async () => {
    renderModal();
    expect(api.get).toHaveBeenCalledWith(expect.stringMatching(/\/users$/), { params: { role: 'assignment_manager' } });
    expect(await screen.findByRole('checkbox', { name: /alice/i })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /bob/i })).not.toBeChecked();
    expect(screen.queryByRole('checkbox', { name: /stu/i })).not.toBeInTheDocument();
  });

  it('marks a disabled manager account', async () => {
    renderModal();
    expect(await screen.findByRole('checkbox', { name: /bob.*disabled/i })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /alice.*disabled/i })).not.toBeInTheDocument();
  });

  it('saves the full new list of managers', async () => {
    renderModal();
    await userEvent.click(await screen.findByRole('checkbox', { name: /alice/i }));
    await userEvent.click(screen.getByRole('checkbox', { name: /bob/i }));
    await save();

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(api.put).toHaveBeenCalledWith(expect.stringMatching(/\/assignments\/a-1\/managers$/), { userIds: ['am-2'] });
  });

  it('warns before the last manager is removed, and still allows it', async () => {
    renderModal();
    const alice = await screen.findByRole('checkbox', { name: /alice/i });
    expect(screen.queryByText(/only admins/i)).not.toBeInTheDocument();
    await userEvent.click(alice);
    expect(screen.getByText(/only admins/i)).toBeInTheDocument();
    await save();

    await waitFor(() => expect(api.put).toHaveBeenCalledWith(expect.any(String), { userIds: [] }));
  });

  it('drops a listed manager whose account no longer has the manager role', async () => {
    mockApi({ managers: [ALICE, STUDENT] });
    renderModal();
    await userEvent.click(await screen.findByRole('checkbox', { name: /bob/i }));
    await save();

    await waitFor(() => expect(api.put).toHaveBeenCalledWith(expect.any(String), { userIds: ['am-1', 'am-2'] }));
  });

  it('keeps the dialog and the choices when saving fails', async () => {
    api.put.mockRejectedValue({ response: { data: { error: 'One or more users do not exist' } } });
    renderModal();
    await userEvent.click(await screen.findByRole('checkbox', { name: /bob/i }));
    await save();

    expect(await screen.findByText('One or more users do not exist')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /bob/i })).toBeChecked();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('cannot save when the current managers failed to load', async () => {
    api.get.mockRejectedValue(new Error('network'));
    renderModal();
    expect(await screen.findByText('Failed to load assignment managers')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('points to the Users page when there are no manager accounts', async () => {
    mockApi({ users: [STUDENT], managers: [] });
    renderModal();
    expect(await screen.findByRole('link', { name: /users page/i })).toHaveAttribute('href', '/users');
  });

  it('can clear a former manager when no manager accounts are left', async () => {
    mockApi({ users: [STUDENT], managers: [STUDENT] });
    renderModal();
    await screen.findByRole('link', { name: /users page/i });
    await save();
    await waitFor(() => expect(api.put).toHaveBeenCalledWith(expect.any(String), { userIds: [] }));
  });

  it('cannot be dismissed while it is saving', async () => {
    let finishSave;
    api.put.mockReturnValue(new Promise((resolve) => (finishSave = resolve)));
    renderModal();
    await userEvent.click(await screen.findByRole('checkbox', { name: /bob/i }));
    await save();

    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();

    finishSave({ data: {} });
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('closes on Escape when it is not saving', async () => {
    renderModal();
    await screen.findByRole('checkbox', { name: /bob/i });
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('cancels without saving', async () => {
    renderModal();
    await userEvent.click(await screen.findByRole('checkbox', { name: /bob/i }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.put).not.toHaveBeenCalled();
  });
});
