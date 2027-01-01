jest.mock('../../../src/db/pool', () => ({ connect: jest.fn() }));

const pool = require('../../../src/db/pool');
const { withTransaction } = require('../../../src/db/transaction');

describe('withTransaction', () => {
  let client;

  beforeEach(() => {
    client = { query: jest.fn().mockResolvedValue({}), release: jest.fn() };
    pool.connect.mockResolvedValue(client);
  });

  const statements = () => client.query.mock.calls.map(([sql]) => sql);

  it('commits the work and returns its result', async () => {
    const result = await withTransaction(async (c) => {
      await c.query('WORK');
      return 'done';
    });

    expect(result).toBe('done');
    expect(statements()).toEqual(['BEGIN', 'WORK', 'COMMIT']);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('rolls back, releases the connection and re-throws when the work fails', async () => {
    const work = () => Promise.reject(new Error('boom'));

    await expect(withTransaction(work)).rejects.toThrow('boom');

    expect(statements()).toEqual(['BEGIN', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('releases the connection when the roll back fails too', async () => {
    client.query.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('connection lost'));

    await expect(withTransaction(() => Promise.reject(new Error('boom')))).rejects.toThrow('connection lost');

    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
