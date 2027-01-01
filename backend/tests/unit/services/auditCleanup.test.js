jest.mock('../../../src/db/pool', () => ({ query: jest.fn() }));
jest.mock('../../../src/utils/logger', () => ({ logger: { info: jest.fn(), error: jest.fn() } }));

const pool = require('../../../src/db/pool');
const { logger } = require('../../../src/utils/logger');
const { startAuditCleanup } = require('../../../src/services/auditCleanup');

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

describe('startAuditCleanup', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('deletes old history at the start and then once a day', async () => {
    pool.query.mockResolvedValue({ rowCount: 0 });

    startAuditCleanup();
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('FROM audit_log'), ['2 years']);

    await jest.advanceTimersByTimeAsync(ONE_DAY_MS - 1);
    expect(pool.query).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(pool.query).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(ONE_DAY_MS);
    expect(pool.query).toHaveBeenCalledTimes(3);
  });

  it('reports how many rows it deleted', async () => {
    pool.query.mockResolvedValue({ rowCount: 7 });

    startAuditCleanup();
    await jest.advanceTimersByTimeAsync(0);

    expect(logger.info).toHaveBeenCalledWith('Deleted old history rows', { deleted: 7 });
  });

  it('logs a failure and tries again the next day', async () => {
    pool.query.mockRejectedValueOnce(Object.assign(new Error('database down'), { code: '57P01' }));
    pool.query.mockResolvedValue({ rowCount: 1 });

    startAuditCleanup();
    await jest.advanceTimersByTimeAsync(0);
    expect(logger.error).toHaveBeenCalledWith('History clean-up failed', { err: 'database down', code: '57P01' });

    await jest.advanceTimersByTimeAsync(ONE_DAY_MS);
    expect(logger.info).toHaveBeenCalledWith('Deleted old history rows', { deleted: 1 });
  });

  it('does not keep the process alive', () => {
    pool.query.mockResolvedValue({ rowCount: 0 });
    const setIntervalSpy = jest.spyOn(global, 'setInterval');

    startAuditCleanup();

    expect(setIntervalSpy.mock.results[0].value.hasRef()).toBe(false);
  });
});
