/* global File */
import { render, screen, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import api from '@/utils/api';
import ImportUsers from '../../../src/pages/ImportUsers.jsx';

jest.mock('@/utils/api');
jest.mock('../../../src/context/AuthContext.jsx', () => ({
  useAuth: jest.fn(() => ({
    user: { id: 'u1', username: 'admin', role: 'admin' },
    isAdmin: true,
    isAssignmentManager: true,
  })),
}));

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

// ── API route mocks ──────────────────────────────────────────────────────────

const SUBJECTS = [
  { id: 'sub-1', name: 'Subject One' },
  { id: 'sub-2', name: 'Subject Two' },
];

/**
 * Install a url-router implementation on api.get so every endpoint the page
 * touches (GET /subjects on mount, GET /users for the conflict check) is
 * served independently.
 */
function mockApiRoutes({ users = [], subjects = SUBJECTS, usersError = null, subjectsError = null } = {}) {
  api.get.mockImplementation((url) => {
    if (url.endsWith('/subjects')) {
      return subjectsError ? Promise.reject(subjectsError) : Promise.resolve({ data: { subjects } });
    }
    if (url.endsWith('/users')) {
      return usersError ? Promise.reject(usersError) : Promise.resolve({ data: { users } });
    }
    return Promise.reject(new Error(`Unexpected url: ${url}`));
  });
}

// ── FileReader mock ──────────────────────────────────────────────────────────
// JSDOM's FileReader is asynchronous and can be unreliable in tests. We mock
// it so readAsText fires onload via a resolved microtask, using content stored
// on the File object.
function setupFileReaderMock() {
  const OriginalFileReader = global.FileReader;

  class MockFileReader {
    constructor() {
      this.onload = null;
    }

    // Synchronous readAsText: fires onload immediately so state updates
    // happen inside React's act() boundary (triggered by fireEvent.change).
    readAsText(file) {
      const text = file.__testContent !== undefined ? file.__testContent : '';
      this.result = text;
      if (this.onload) {
        this.onload({ target: { result: text } });
      }
    }
  }

  global.FileReader = MockFileReader;
  return () => {
    global.FileReader = OriginalFileReader;
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeCsvFile(content, name = 'users.csv') {
  const file = new File([content], name, { type: 'text/csv' });
  // Store content for the MockFileReader
  file.__testContent = content;
  return file;
}

/**
 * Simulate a CSV file selection via the hidden file input.
 * We set `files` via defineProperty (read-only in JSDOM) and fire a change
 * event so the component's onChange handler runs.
 */
function uploadCsv(content, name = 'users.csv') {
  const file = makeCsvFile(content, name);
  const input = document.querySelector('input[type="file"]');
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  // Wrap in act() so React flushes state updates from the synchronous
  // MockFileReader.onload callback before continuing.
  act(() => {
    fireEvent.change(input);
  });
}

async function renderPage() {
  const utils = render(
    <MemoryRouter>
      <ImportUsers />
    </MemoryRouter>
  );
  // Flush the GET /subjects fetch fired on mount
  await act(async () => {});
  return utils;
}

/**
 * Assert that step 2 (Map Columns) is visible.
 * The column-mapping <select> elements only exist in step 2's mapping table.
 * Since uploadCsv() uses act(), step 2 is already rendered before this runs.
 */
function waitForStep2() {
  // synchronous — act() in uploadCsv already flushed React state updates
  expect(screen.getAllByRole('combobox').length).toBeGreaterThan(0);
}

/**
 * Wait for step 3 (Preview) to be visible.
 * We wait for the "Import" button, which only appears in step 3.
 */
async function waitForStep3() {
  await screen.findByRole('button', { name: 'Import' });
}

/** Select the target subject in the step-3 options panel. */
async function chooseSubject(id = 'sub-1') {
  await userEvent.selectOptions(screen.getByLabelText(/target subject/i), id);
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('ImportUsers page', () => {
  let restoreFileReader;

  beforeEach(() => {
    jest.clearAllMocks();
    mockApiRoutes();
    restoreFileReader = setupFileReaderMock();
  });

  afterEach(() => {
    restoreFileReader();
  });

  // ── Step 1: Upload ─────────────────────────────────────────────────────────

  describe('Step 1 — Upload', () => {
    it('renders upload area on initial render', async () => {
      await renderPage();
      expect(screen.getByText(/upload csv file/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /cancel/i })).toBeInTheDocument();
    });

    it('Cancel button navigates to /users', async () => {
      await renderPage();
      await userEvent.click(screen.getByRole('button', { name: /cancel/i }));
      expect(mockNavigate).toHaveBeenCalledWith('/users');
    });

    it('"Back to Users" button navigates to /users', async () => {
      await renderPage();
      await userEvent.click(screen.getAllByRole('button', { name: /back to users/i })[0]);
      expect(mockNavigate).toHaveBeenCalledWith('/users');
    });

    it('shows error when a non-CSV file is uploaded', async () => {
      await renderPage();
      const file = new File(['hello'], 'data.txt', { type: 'text/plain' });
      file.__testContent = 'hello';
      const input = document.querySelector('input[type="file"]');
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      act(() => {
        fireEvent.change(input);
      });
      expect(await screen.findByText(/please upload a csv/i)).toBeInTheDocument();
    });

    it('shows error when CSV has no data rows', async () => {
      await renderPage();
      // Header row + blank data row → parser filters blank rows → 0 data rows
      uploadCsv('username,email,firstName,lastName\n,,,,');
      expect(await screen.findByText(/no data rows found/i)).toBeInTheDocument();
    });

    it('advances to step 2 after a valid CSV upload', async () => {
      await renderPage();
      uploadCsv('username,email,firstName,lastName\njdoe,jdoe@test.com,John,Doe');
      // Wait for a combobox to appear — they only exist in step 2
      waitForStep2();
      expect(screen.getAllByRole('combobox').length).toBeGreaterThan(0);
    });

    it('accepts a valid CSV via drag and drop and advances to step 2', async () => {
      await renderPage();
      const file = makeCsvFile('username,email,firstName,lastName\njdoe,jdoe@test.com,John,Doe');
      const dropzone = screen.getByRole('button', { name: /click to browse/i });
      act(() => {
        fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });
      });
      waitForStep2();
      expect(screen.getAllByRole('combobox').length).toBeGreaterThan(0);
    });

    it('shows error when a non-CSV file is dropped', async () => {
      await renderPage();
      const file = new File(['hello'], 'data.txt', { type: 'text/plain' });
      file.__testContent = 'hello';
      const dropzone = screen.getByRole('button', { name: /click to browse/i });
      act(() => {
        fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });
      });
      expect(await screen.findByText(/please upload a csv/i)).toBeInTheDocument();
    });
  });

  // ── Step 2: Map Columns ────────────────────────────────────────────────────

  describe('Step 2 — Map Columns', () => {
    const validCsv = 'username,email,firstName,lastName\njdoe,jdoe@test.com,John,Doe';

    it('auto-detects column mappings from header names', async () => {
      await renderPage();
      uploadCsv(validCsv);
      waitForStep2();
      const values = screen.getAllByRole('combobox').map((s) => s.value);
      expect(values).toContain('username');
      expect(values).toContain('email');
      expect(values).toContain('firstName');
      expect(values).toContain('lastName');
    });

    it('shows validation error when required fields are not mapped', async () => {
      await renderPage();
      uploadCsv('col1,col2\nval1,val2');
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      expect(await screen.findByText(/required fields not mapped/i)).toBeInTheDocument();
    });

    it('"Send setup email" checkbox defaults to unchecked', async () => {
      await renderPage();
      uploadCsv(validCsv);
      waitForStep2();
      const checkbox = screen.getByRole('checkbox');
      expect(checkbox).not.toBeChecked();
    });

    it('Back button returns to step 1', async () => {
      await renderPage();
      uploadCsv(validCsv);
      waitForStep2();
      // "Back" exact name to avoid matching "Back to Users" breadcrumb
      await userEvent.click(screen.getByRole('button', { name: 'Back' }));
      expect(screen.getByText(/upload csv file/i)).toBeInTheDocument();
    });

    it('loads preview and advances to step 3 on success', async () => {
      await renderPage();
      uploadCsv(validCsv);
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
      expect(screen.getByText(/import preview/i)).toBeInTheDocument();
    });

    it('shows error when fetching existing users fails', async () => {
      mockApiRoutes({ usersError: { response: { data: { error: 'Server error' } } } });
      await renderPage();
      uploadCsv(validCsv);
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      expect(await screen.findByText('Server error')).toBeInTheDocument();
    });
  });

  // ── Step 3: Preview ────────────────────────────────────────────────────────

  describe('Step 3 — Preview', () => {
    const twoCsv = 'username,email,firstName,lastName\njdoe,jdoe@test.com,John,Doe\njane,jane@test.com,Jane,Smith';

    async function goToPreview({ existingUsers = [], csv = twoCsv } = {}) {
      mockApiRoutes({ users: existingUsers });
      await renderPage();
      uploadCsv(csv);
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
    }

    it('shows "New" status badge for non-conflicting rows', async () => {
      await goToPreview();
      const badges = screen.getAllByText('New');
      expect(badges.length).toBeGreaterThan(0);
    });

    it('marks existing users as keeping their details by default', async () => {
      await goToPreview({
        existingUsers: [{ username: 'jdoe', email: 'jdoe@test.com', role_name: 'user' }],
      });
      expect(screen.getByText('Existing – keep details')).toBeInTheDocument();
      expect(screen.getByText('1 existing')).toBeInTheDocument();
    });

    it('can import a file in which every user already exists', async () => {
      api.post.mockResolvedValue({ data: { imported: 0, enrolled: 2, skipped: 0, suspended: 0, errors: [] } });
      await goToPreview({
        existingUsers: [
          { username: 'jdoe', email: 'jdoe@test.com', role_name: 'user' },
          { username: 'jane', email: 'jane@test.com', role_name: 'user' },
        ],
      });
      await chooseSubject();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));

      expect(await screen.findByText('0 imported · 2 existing added · 0 already in subject')).toBeInTheDocument();
      const [, payload] = api.post.mock.calls[0];
      expect(payload.conflictAction).toBe('skip');
      expect(payload.users.map((u) => u.username)).toEqual(['jdoe', 'jane']);
    });

    it('does not report subject membership counts after an overwrite', async () => {
      api.post.mockResolvedValue({ data: { imported: 2, enrolled: 0, skipped: 0, suspended: 0, errors: [] } });
      await goToPreview({
        existingUsers: [{ username: 'jdoe', email: 'jdoe@test.com', role_name: 'user' }],
      });
      await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
      await chooseSubject();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));

      expect(await screen.findByText('2 imported')).toBeInTheDocument();
      expect(screen.queryByText(/already in subject/)).not.toBeInTheDocument();
    });

    describe('Replacing student IDs', () => {
      const existingUsers = [
        { id: 'u1', username: 'jdoe', email: 'jdoe@test.com', role_name: 'user', student_id: 'S1' },
        { id: 'u2', username: 'jane', email: 'jane@test.com', role_name: 'user', student_id: 'S2' },
        { id: 'u3', username: 'someone', email: 'someone@test.com', role_name: 'user', student_id: 'S3' },
      ];
      // jdoe has an ID in the file and jane has none
      const csv =
        'username,email,firstName,lastName,studentId\njdoe,jdoe@test.com,John,Doe,S9\njane,jane@test.com,Jane,Smith,';
      const replaceBox = () => screen.queryByRole('checkbox', { name: /replace student ids/i });
      const sentFlag = async () => {
        api.post.mockResolvedValue({ data: { imported: 2, enrolled: 0, skipped: 0, suspended: 0, errors: [] } });
        await chooseSubject();
        await userEvent.click(screen.getByRole('button', { name: 'Import' }));
        await screen.findByText('Import Complete');
        return api.post.mock.calls[0][1].replaceStudentIds;
      };

      it('is offered only when overwriting, and is off by default', async () => {
        await goToPreview({ existingUsers, csv });
        expect(replaceBox()).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
        expect(replaceBox()).not.toBeChecked();
        expect(screen.queryByText(/will be removed/)).not.toBeInTheDocument();
        expect(await sentFlag()).toBe(false);
      });

      it('says how many saved IDs will be removed before it is sent', async () => {
        await goToPreview({ existingUsers, csv });
        await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
        await userEvent.click(replaceBox());
        expect(screen.getByText(/1 student has no ID in this file/)).toBeInTheDocument();
        expect(await sentFlag()).toBe(true);
      });

      it('is not sent when the user goes back to keeping details', async () => {
        await goToPreview({ existingUsers, csv });
        await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
        await userEvent.click(replaceBox());
        await userEvent.click(screen.getByRole('radio', { name: /keep their details/i }));
        expect(await sentFlag()).toBe(false);
      });

      it('drops a student whose ID is repeated in the file only when replacing', async () => {
        await goToPreview({ existingUsers, csv: `${csv}S9` });
        await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
        await userEvent.click(replaceBox());
        expect(screen.getByText('Duplicate in file')).toBeInTheDocument();
        await userEvent.click(replaceBox());
        expect(screen.queryByText('Duplicate in file')).not.toBeInTheDocument();
        await sentFlag();
        expect(api.post.mock.calls[0][1].users.map((u) => u.username)).toEqual(['jdoe', 'jane']);
      });

      it('still drops a new account whose ID is repeated in the file', async () => {
        await goToPreview({ existingUsers: [], csv: `${csv}s9` });
        expect(screen.getByText('Duplicate in file')).toBeInTheDocument();
        await sentFlag();
        expect(api.post.mock.calls[0][1].users.map((u) => u.username)).toEqual(['jdoe']);
      });

      it('treats an ID that belongs to someone else as a conflict only when replacing', async () => {
        await goToPreview({ existingUsers, csv: csv.replace('S9', 'S3') });
        await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
        expect(screen.queryByText('Conflict (email/ID taken)')).not.toBeInTheDocument();
        await userEvent.click(replaceBox());
        expect(screen.getByText('Conflict (email/ID taken)')).toBeInTheDocument();
      });
    });

    describe('Clearing missing names', () => {
      const existingUsers = [
        { id: 'u1', username: 'jdoe', email: 'jdoe@test.com', role_name: 'user', first_name: 'John', last_name: 'Doe' },
        { id: 'u2', username: 'jane', email: 'jane@test.com', role_name: 'user', first_name: 'Jane', last_name: '-' },
      ];
      // Neither row has a last name, and jane has none saved either
      const csv = 'username,email,firstName\njdoe,jdoe@test.com,Johnny\njane,jane@test.com,Janet';
      const clearBox = () => screen.queryByRole('checkbox', { name: /clear names missing from the file/i });
      const sentFlag = async () => {
        api.post.mockResolvedValue({ data: { imported: 2, enrolled: 0, skipped: 0, suspended: 0, errors: [] } });
        await chooseSubject();
        await userEvent.click(screen.getByRole('button', { name: 'Import' }));
        await screen.findByText('Import Complete');
        return api.post.mock.calls[0][1].clearMissingNames;
      };

      it('is offered only when overwriting, and is off by default', async () => {
        await goToPreview({ existingUsers, csv });
        expect(clearBox()).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
        expect(clearBox()).not.toBeChecked();
        expect(screen.queryByText(/saved name will be/)).not.toBeInTheDocument();
        expect(await sentFlag()).toBe(false);
      });

      it('counts only students who will lose a saved name before it is sent', async () => {
        await goToPreview({ existingUsers, csv });
        await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
        await userEvent.click(clearBox());
        expect(screen.getByText(/1 student has a name missing in this file/)).toBeInTheDocument();
        expect(await sentFlag()).toBe(true);
      });

      it('is not sent when the user goes back to keeping details', async () => {
        await goToPreview({ existingUsers, csv });
        await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
        await userEvent.click(clearBox());
        await userEvent.click(screen.getByRole('radio', { name: /keep their details/i }));
        expect(await sentFlag()).toBe(false);
      });
    });

    it('drops a repeated email only when an earlier row will save it', async () => {
      await goToPreview({
        existingUsers: [
          { id: 'u1', username: 'alice', email: 'alice@test.com', role_name: 'user' },
          { id: 'u2', username: 'carol', email: 'carol@test.com', role_name: 'user' },
        ],
        csv: 'username,email,firstName,lastName\nalice,same@test.com,A,A\ncarol,same@test.com,C,C\nnewbie,Same@test.com,N,N',
      });
      expect(screen.queryByText('Duplicate in file')).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
      expect(screen.getAllByText('Duplicate in file')).toHaveLength(2);
      await userEvent.click(screen.getByRole('radio', { name: /keep their details/i }));

      api.post.mockResolvedValue({ data: { imported: 1, enrolled: 2, skipped: 0, suspended: 0, errors: [] } });
      await chooseSubject();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      await screen.findByText('Import Complete');
      expect(api.post.mock.calls[0][1].users.map((u) => u.username)).toEqual(['alice', 'carol', 'newbie']);
    });

    it('describes the import that was sent, even if the option changes before it finishes', async () => {
      let finishImport;
      api.post.mockReturnValue(new Promise((resolve) => (finishImport = resolve)));
      await goToPreview({
        existingUsers: [{ username: 'jdoe', email: 'jdoe@test.com', role_name: 'user' }],
      });
      await chooseSubject();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
      await act(async () => finishImport({ data: { imported: 1, enrolled: 1, skipped: 0, suspended: 0, errors: [] } }));

      expect(await screen.findByText('1 imported · 1 existing added · 0 already in subject')).toBeInTheDocument();
    });

    it.each(['admin', 'assignment_manager'])('cannot import a file that holds only a %s account', async (role_name) => {
      await goToPreview({
        existingUsers: [{ username: 'jdoe', email: 'jdoe@test.com', role_name }],
        csv: 'username,email,firstName,lastName\njdoe,jdoe@test.com,John,Doe',
      });
      expect(screen.getByText('Staff account – not imported')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();
    });

    it('shows "Existing – overwrite" badge when conflictAction is overwrite', async () => {
      await goToPreview({
        existingUsers: [{ username: 'jdoe', email: 'jdoe@test.com', role_name: 'user' }],
      });
      await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
      expect(screen.getByText('Existing – overwrite')).toBeInTheDocument();
    });

    it('marks staff accounts as not imported when overwriting', async () => {
      await goToPreview({
        existingUsers: [{ username: 'jdoe', email: 'jdoe@test.com', role_name: 'admin' }],
      });
      await userEvent.click(screen.getByRole('radio', { name: /overwrite/i }));
      expect(screen.getByText('Staff account – not imported')).toBeInTheDocument();
    });

    it('shows "Missing" badge when both firstName and lastName cells are empty', async () => {
      await goToPreview({ csv: 'username,email,firstName,lastName\njdoe,jdoe@test.com,,' });
      expect(screen.getByText(/missing:/i)).toBeInTheDocument();
    });

    it('does not show "Missing" badge when only firstName is provided', async () => {
      await goToPreview({ csv: 'username,email,firstName,lastName\njdoe,jdoe@test.com,John,' });
      expect(screen.queryByText(/missing:/i)).not.toBeInTheDocument();
    });

    it('does not show "Missing" badge when only lastName is provided', async () => {
      await goToPreview({ csv: 'username,email,firstName,lastName\njdoe,jdoe@test.com,,Doe' });
      expect(screen.queryByText(/missing:/i)).not.toBeInTheDocument();
    });

    it('submits import and shows result step', async () => {
      api.post.mockResolvedValue({ data: { imported: 2, skipped: 0, errors: [] } });
      await goToPreview();
      await chooseSubject();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      expect(await screen.findByText('Import Complete')).toBeInTheDocument();
    });

    it('lists the setup emails that were not sent on the result step', async () => {
      api.post.mockResolvedValue({
        data: {
          imported: 2,
          skipped: 0,
          errors: [],
          emailErrors: [{ row: 2, identifier: 'jane', reason: 'Failed to send email' }],
        },
      });
      await goToPreview();
      await chooseSubject();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      expect(await screen.findByText('Setup emails not sent (1)')).toBeInTheDocument();
      expect(screen.getByRole('row', { name: '2 jane Failed to send email' })).toBeInTheDocument();
    });

    it('calls POST /users/import with correct payload including subjectId', async () => {
      api.post.mockResolvedValue({ data: { imported: 2, skipped: 0, errors: [] } });
      await goToPreview();
      await chooseSubject('sub-2');
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      await screen.findByText('Import Complete');
      expect(api.post).toHaveBeenCalledWith(
        expect.stringContaining('/users/import'),
        expect.objectContaining({
          conflictAction: 'skip',
          sendSetupEmail: false,
          subjectId: 'sub-2',
          users: expect.any(Array),
        })
      );
    });

    it('shows submit error when import API fails', async () => {
      api.post.mockRejectedValue({ response: { data: { error: 'Import failed' } } });
      await goToPreview();
      await chooseSubject();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      expect(await screen.findByText('Import failed')).toBeInTheDocument();
    });

    it('Cancel button navigates to /users', async () => {
      await goToPreview();
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(mockNavigate).toHaveBeenCalledWith('/users');
    });

    it('Back button returns to step 2', async () => {
      await goToPreview();
      await userEvent.click(screen.getByRole('button', { name: 'Back' }));
      // Step 2 comboboxes reappear
      waitForStep2();
      expect(screen.getAllByRole('combobox').length).toBeGreaterThan(0);
    });
  });

  // ── Target subject selection ───────────────────────────────────────────────

  describe('Target subject selection', () => {
    const twoCsv = 'username,email,firstName,lastName\njdoe,jdoe@test.com,John,Doe\njane,jane@test.com,Jane,Smith';

    async function goToPreview() {
      await renderPage();
      uploadCsv(twoCsv);
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
    }

    it('renders the subject select with options fetched from GET /subjects', async () => {
      await goToPreview();
      const select = screen.getByLabelText(/target subject/i);
      expect(select).toBeInTheDocument();
      expect(select).toHaveValue('');
      expect(screen.getByRole('option', { name: 'Select subject' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'Subject One' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'Subject Two' })).toBeInTheDocument();
      expect(api.get).toHaveBeenCalledWith(expect.stringMatching(/\/subjects$/));
    });

    it('blocks import with "Subject is required" when no subject is chosen', async () => {
      await goToPreview();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      expect(await screen.findByText('Subject is required')).toBeInTheDocument();
      expect(api.post).not.toHaveBeenCalled();
    });

    it('clears the "Subject is required" error once a subject is chosen', async () => {
      await goToPreview();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      expect(await screen.findByText('Subject is required')).toBeInTheDocument();
      await chooseSubject();
      expect(screen.queryByText('Subject is required')).not.toBeInTheDocument();
    });

    it('sends the selected subjectId in the POST body', async () => {
      api.post.mockResolvedValue({ data: { imported: 2, skipped: 0, errors: [] } });
      await goToPreview();
      await chooseSubject('sub-1');
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      await screen.findByText('Import Complete');
      expect(api.post).toHaveBeenCalledWith(
        expect.stringContaining('/users/import'),
        expect.objectContaining({ subjectId: 'sub-1' })
      );
    });

    it('surfaces a 403 error message from the API', async () => {
      api.post.mockRejectedValue({
        response: { status: 403, data: { error: 'You do not manage an assignment in this subject' } },
      });
      await goToPreview();
      await chooseSubject();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      expect(await screen.findByText('You do not manage an assignment in this subject')).toBeInTheDocument();
    });

    it('shows a permission fallback message for a 403 without a server error message', async () => {
      api.post.mockRejectedValue({ response: { status: 403, data: {} } });
      await goToPreview();
      await chooseSubject();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      expect(await screen.findByText(/do not have permission to import users into this subject/i)).toBeInTheDocument();
    });

    it('shows an error when subjects fail to load', async () => {
      mockApiRoutes({ subjectsError: new Error('network') });
      await goToPreview();
      expect(screen.getByText(/failed to load subjects/i)).toBeInTheDocument();
    });
  });

  // ── Step 4: Result ─────────────────────────────────────────────────────────

  describe('Step 4 — Result', () => {
    async function goToResult({ imported = 2, enrolled = 0, skipped = 0, suspended = 0, errors = [] } = {}) {
      api.post.mockResolvedValue({ data: { imported, enrolled, skipped, suspended, errors } });
      await renderPage();
      uploadCsv('username,email,firstName,lastName\njdoe,jdoe@test.com,John,Doe\njane,jane@test.com,Jane,Smith');
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
      await chooseSubject();
      await userEvent.click(screen.getByRole('button', { name: 'Import' }));
      await screen.findByText('Import Complete');
    }

    it('shows "Import Complete" heading', async () => {
      await goToResult();
      expect(screen.getByText('Import Complete')).toBeInTheDocument();
    });

    it('shows row-level errors when present', async () => {
      await goToResult({
        imported: 1,
        skipped: 0,
        errors: [{ row: 2, identifier: 'jdoe', reason: 'Email already exists' }],
      });
      expect(screen.getByText('Email already exists')).toBeInTheDocument();
    });

    it('counts the rows left out because their email belongs to someone else', async () => {
      mockApiRoutes({ users: [{ id: 'u9', username: 'other', email: 'jane@test.com', role_name: 'user' }] });
      await goToResult({ imported: 1 });
      expect(screen.getByText(/1 imported · .* · 1 row not sent/)).toBeInTheDocument();
    });

    it('says when students stay suspended in the subject', async () => {
      await goToResult({ imported: 0, skipped: 2, suspended: 2 });
      expect(screen.getByText(/2 students are suspended in this subject/)).toBeInTheDocument();
    });

    it('does not mention suspension when nobody is suspended', async () => {
      await goToResult();
      expect(screen.queryByText(/suspended in this subject/)).not.toBeInTheDocument();
    });

    it('"Import Another File" resets to step 1', async () => {
      await goToResult();
      await userEvent.click(screen.getByRole('button', { name: /import another file/i }));
      expect(screen.getByText(/upload csv file/i)).toBeInTheDocument();
    });

    it('"Back to Users" navigates to /users', async () => {
      await goToResult();
      // Two "Back to Users" buttons exist (breadcrumb + step-4 footer); either works
      const btns = screen.getAllByRole('button', { name: /back to users/i });
      await userEvent.click(btns[btns.length - 1]);
      expect(mockNavigate).toHaveBeenCalledWith('/users');
    });
  });

  // ── Full Name column mapping ───────────────────────────────────────────────

  describe('Full Name column mapping', () => {
    it('splits "First Last" format correctly in preview', async () => {
      await renderPage();
      // "name" header auto-detects to fullNameFL
      uploadCsv('username,email,name\njdoe,jdoe@test.com,John Doe');
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
      expect(screen.getByText('John')).toBeInTheDocument();
      expect(screen.getByText('Doe')).toBeInTheDocument();
    });

    it('splits "First, Last" comma format correctly for fullNameFL', async () => {
      await renderPage();
      uploadCsv('username,email,name\njdoe,jdoe@test.com,"John, Doe"');
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
      expect(screen.getByText('John')).toBeInTheDocument();
      expect(screen.getByText('Doe')).toBeInTheDocument();
    });

    it('splits "Last, First" format correctly when mapped to fullNameLF', async () => {
      await renderPage();
      // "fullname" auto-detects to fullNameFL; we'll change it to fullNameLF
      uploadCsv('username,email,fullname\njdoe,jdoe@test.com,"Doe, John"');
      waitForStep2();

      // Third column (index 2) — change mapping to fullNameLF
      const selects = screen.getAllByRole('combobox');
      fireEvent.change(selects[2], { target: { value: 'fullNameLF' } });

      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
      expect(screen.getByText('John')).toBeInTheDocument();
      expect(screen.getByText('Doe')).toBeInTheDocument();
    });
  });

  // ── Dynamic dropdown exclusion ─────────────────────────────────────────────

  describe('Dynamic dropdown exclusion', () => {
    const fiveColCsv = 'colA,colB,colC,colD,colE\n1,2,3,4,5';

    function getOptionsForColumn(colIndex) {
      const selects = screen.getAllByRole('combobox');
      return Array.from(selects[colIndex].options).map((o) => o.value);
    }

    it('hides a selected field from other column dropdowns', async () => {
      await renderPage();
      uploadCsv(fiveColCsv);
      waitForStep2();

      // Map column 0 to "username"
      fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'username' } });

      // Column 1 should not offer "username"
      expect(getOptionsForColumn(1)).not.toContain('username');
      // But column 0 should still show it (it's the current value)
      expect(getOptionsForColumn(0)).toContain('username');
    });

    it('hides fullName options when firstName is selected', async () => {
      await renderPage();
      uploadCsv(fiveColCsv);
      waitForStep2();

      fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'firstName' } });

      const otherOpts = getOptionsForColumn(1);
      expect(otherOpts).not.toContain('firstName');
      expect(otherOpts).not.toContain('fullNameFL');
      expect(otherOpts).not.toContain('fullNameLF');
      // lastName should still be available
      expect(otherOpts).toContain('lastName');
    });

    it('hides firstName, lastName, and both fullName options when fullNameFL is selected', async () => {
      await renderPage();
      uploadCsv(fiveColCsv);
      waitForStep2();

      fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'fullNameFL' } });

      const otherOpts = getOptionsForColumn(1);
      expect(otherOpts).not.toContain('firstName');
      expect(otherOpts).not.toContain('lastName');
      expect(otherOpts).not.toContain('fullNameFL');
      expect(otherOpts).not.toContain('fullNameLF');
    });

    it('clears conflicting selections when a new value creates a conflict', async () => {
      await renderPage();
      uploadCsv(fiveColCsv);
      waitForStep2();

      // Re-query combobox references after each change (React re-renders replace DOM nodes)
      fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'firstName' } });
      fireEvent.change(screen.getAllByRole('combobox')[1], { target: { value: 'lastName' } });

      // Verify both are set before the conflicting change
      expect(screen.getAllByRole('combobox')[0].value).toBe('firstName');
      expect(screen.getAllByRole('combobox')[1].value).toBe('lastName');

      // Now change column 0 to fullNameFL — this should clear column 1 (lastName conflicts)
      fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'fullNameFL' } });

      expect(screen.getAllByRole('combobox')[0].value).toBe('fullNameFL');
      expect(screen.getAllByRole('combobox')[1].value).toBe('');
    });

    it('autoDetect does not assign duplicate fields to multiple columns', async () => {
      await renderPage();
      // Two columns named "email" — only the first should get the mapping
      uploadCsv('email,email,firstName,lastName\na@t.com,b@t.com,John,Doe');
      waitForStep2();

      const selects = screen.getAllByRole('combobox');
      expect(selects[0].value).toBe('email');
      expect(selects[1].value).toBe('');
    });

    it('autoDetect blocks fullName when firstName/lastName are already assigned', async () => {
      await renderPage();
      uploadCsv('firstName,lastName,name\nJohn,Doe,John Doe');
      waitForStep2();

      const selects = screen.getAllByRole('combobox');
      expect(selects[0].value).toBe('firstName');
      expect(selects[1].value).toBe('lastName');
      // "name" would auto-detect to fullNameFL, but it conflicts
      expect(selects[2].value).toBe('');
    });
  });

  // ── Duplicate and conflict detection ──────────────────────────────────────

  describe('Duplicate and conflict detection', () => {
    it('shows "Duplicate in file" badge for intra-CSV duplicate usernames', async () => {
      await renderPage();
      uploadCsv('username,email,firstName,lastName\njdoe,jdoe@a.com,John,Doe\njdoe,jdoe@b.com,Jane,Doe');
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
      expect(screen.getByText('Duplicate in file')).toBeInTheDocument();
    });

    it('shows "Duplicate in file" badge for intra-CSV duplicate emails', async () => {
      await renderPage();
      uploadCsv('username,email,firstName,lastName\njdoe,same@test.com,John,Doe\njane,same@test.com,Jane,Smith');
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
      expect(screen.getByText('Duplicate in file')).toBeInTheDocument();
    });

    it('shows "Conflict (email/ID taken)" for email conflict with existing user', async () => {
      mockApiRoutes({
        users: [{ username: 'other', email: 'taken@test.com', role_name: 'user' }],
      });
      await renderPage();
      uploadCsv('username,email,firstName,lastName\nnewuser,taken@test.com,New,User');
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
      expect(screen.getByText('Conflict (email/ID taken)')).toBeInTheDocument();
    });

    it('shows "Conflict (email/ID taken)" for student ID conflict with existing user', async () => {
      mockApiRoutes({
        users: [{ username: 'other', email: 'other@test.com', role_name: 'user', student_id: 'S123' }],
      });
      await renderPage();
      uploadCsv('username,email,firstName,lastName,student id\nnewuser,new@test.com,New,User,S123');
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
      expect(screen.getByText('Conflict (email/ID taken)')).toBeInTheDocument();
    });

    it('does not send conflict rows to the import API', async () => {
      mockApiRoutes({
        users: [{ username: 'other', email: 'taken@test.com', role_name: 'user' }],
      });
      api.post.mockResolvedValue({ data: { imported: 0, skipped: 0, errors: [] } });
      await renderPage();
      uploadCsv('username,email,firstName,lastName\nnewuser,taken@test.com,New,User');
      waitForStep2();
      await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
      await waitForStep3();
      // Import button should be disabled since the only row is a conflict
      expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();
    });
  });
});
