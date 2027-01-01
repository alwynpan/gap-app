jest.mock('../../../src/db/pool', () => ({
  query: jest.fn(),
  connect: jest.fn(),
}));

const pool = require('../../../src/db/pool');
const Assignment = require('../../../src/models/Assignment');

const SUBJECT_ID = 's0000000-0000-0000-0000-000000000001';
const ASSIGNMENT_ID = 'a0000000-0000-0000-0000-000000000001';
const USER_ID = 'u0000000-0000-0000-0000-000000000001';
const AUDIT = { actorId: 'c0000000-0000-4000-8000-000000000001' };

describe('Assignment Model', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Writes run in a transaction; send their queries to the same mock
    pool.connect.mockResolvedValue({ query: pool.query, release: jest.fn() });
  });

  describe('findAll', () => {
    it('returns all assignments with subject name and group count', async () => {
      const rows = [{ id: ASSIGNMENT_ID, name: 'A1', subject_id: SUBJECT_ID, subject_name: 'S1', group_count: 3 }];
      pool.query.mockResolvedValue({ rows });

      const result = await Assignment.findAll();

      expect(pool.query.mock.calls[0][0]).toEqual(expect.stringContaining('FROM assignments'));
      expect(result).toEqual(rows);
    });

    it('filters by subjectId when provided', async () => {
      pool.query.mockResolvedValue({ rows: [] });

      await Assignment.findAll({ subjectId: SUBJECT_ID });

      expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('a.subject_id = $1'), [SUBJECT_ID]);
    });
  });

  describe('findById', () => {
    it('returns the assignment with subject info', async () => {
      const row = { id: ASSIGNMENT_ID, name: 'A1', subject_id: SUBJECT_ID, subject_name: 'S1' };
      pool.query.mockResolvedValue({ rows: [row] });

      const result = await Assignment.findById(ASSIGNMENT_ID);

      expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('WHERE a.id = $1'), [ASSIGNMENT_ID]);
      expect(result).toEqual(row);
    });

    it('returns null when not found', async () => {
      pool.query.mockResolvedValue({ rows: [] });
      expect(await Assignment.findById(ASSIGNMENT_ID)).toBeNull();
    });
  });

  describe('findByName', () => {
    it('matches case-insensitively within the subject', async () => {
      pool.query.mockResolvedValue({ rows: [{ id: ASSIGNMENT_ID }] });

      await Assignment.findByName(SUBJECT_ID, 'a1');

      expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('subject_id = $1'), [SUBJECT_ID, 'a1']);
      expect(pool.query.mock.calls[0][0]).toEqual(expect.stringContaining('LOWER(name) = LOWER($2)'));
    });

    it('returns null when not found', async () => {
      pool.query.mockResolvedValue({ rows: [] });
      expect(await Assignment.findByName(SUBJECT_ID, 'nope')).toBeNull();
    });
  });

  describe('create', () => {
    it('inserts with subject id and returns the row', async () => {
      const row = { id: ASSIGNMENT_ID, subject_id: SUBJECT_ID, name: 'A1' };
      pool.query.mockResolvedValue({ rows: [row] });

      const result = await Assignment.create(SUBJECT_ID, 'A1', AUDIT);

      expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO assignments'), [SUBJECT_ID, 'A1']);
      expect(result).toEqual(row);
    });

    it('saves nothing when the subject is gone', async () => {
      pool.query.mockResolvedValue({ rows: [] });

      await expect(Assignment.create(SUBJECT_ID, 'A1', AUDIT)).rejects.toMatchObject({
        message: 'Subject not found',
        statusCode: 404,
      });
      expect(pool.query).not.toHaveBeenCalledWith(expect.stringContaining('INSERT'), expect.anything());
      expect(pool.query).toHaveBeenLastCalledWith('ROLLBACK');
    });

    it('propagates unique-constraint errors', async () => {
      const err = new Error('duplicate');
      err.code = '23505';
      pool.query.mockRejectedValue(err);
      await expect(Assignment.create(SUBJECT_ID, 'Dup', AUDIT)).rejects.toMatchObject({ code: '23505' });
    });
  });

  describe('update', () => {
    it('updates the name', async () => {
      const row = { id: ASSIGNMENT_ID, name: 'Renamed' };
      pool.query.mockResolvedValue({ rows: [row] });

      const result = await Assignment.update(ASSIGNMENT_ID, { name: 'Renamed' }, AUDIT);

      expect(pool.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE assignments SET'),
        expect.arrayContaining(['Renamed', ASSIGNMENT_ID])
      );
      expect(result).toEqual(row);
    });

    it('falls back to findById when no fields provided', async () => {
      pool.query.mockResolvedValue({ rows: [{ id: ASSIGNMENT_ID }] });
      await Assignment.update(ASSIGNMENT_ID, {}, AUDIT);
      expect(pool.query.mock.calls[0][0]).toEqual(expect.stringContaining('WHERE a.id = $1'));
    });
  });

  describe('delete', () => {
    it('deletes and returns the row', async () => {
      const row = { id: ASSIGNMENT_ID };
      pool.query.mockResolvedValue({ rows: [row] });

      const result = await Assignment.delete(ASSIGNMENT_ID, AUDIT);

      expect(pool.query).toHaveBeenCalledWith('DELETE FROM assignments WHERE id = $1 RETURNING *', [ASSIGNMENT_ID]);
      expect(result).toEqual(row);
    });
  });

  describe('findForUser', () => {
    it('returns assignments in the user subjects (derived participation)', async () => {
      const rows = [{ id: ASSIGNMENT_ID, subject_id: SUBJECT_ID }];
      pool.query.mockResolvedValue({ rows });

      const result = await Assignment.findForUser(USER_ID);

      expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('user_subjects'), [USER_ID]);
      expect(result).toEqual(rows);
    });

    it('excludes assignments of subjects where the membership is suspended', async () => {
      pool.query.mockResolvedValue({ rows: [] });

      await Assignment.findForUser(USER_ID);

      expect(pool.query.mock.calls[0][0]).toEqual(expect.stringContaining('us.enabled = true'));
    });
  });
});
