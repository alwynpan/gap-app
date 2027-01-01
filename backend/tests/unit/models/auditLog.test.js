jest.mock('../../../src/db/pool', () => ({ query: jest.fn() }));

const AuditLog = require('../../../src/models/AuditLog');

const ACTOR_ID = 'c0000000-0000-4000-8000-000000000001';
const USER_ID = 'c0000000-0000-4000-8000-000000000002';

// What the saved rows look like is checked against a real database in the
// integration suite.
describe('AuditLog Model', () => {
  let client;

  beforeEach(() => {
    client = { query: jest.fn().mockResolvedValue({}) };
  });

  const savedRows = () => JSON.parse(client.query.mock.calls[0][1][1]);

  it.each([undefined, null, {}, { actorId: undefined }, { actorId: '' }])(
    'refuses a change without an actor (%p), even when there is nothing to record',
    async (audit) => {
      await expect(AuditLog.record(client, audit, [])).rejects.toThrow('needs the account that made the change');
      expect(client.query).not.toHaveBeenCalled();
    }
  );

  it('writes nothing when nothing changed', async () => {
    await AuditLog.record(client, { actorId: ACTOR_ID }, []);

    expect(client.query).not.toHaveBeenCalled();
  });

  it('writes all changes in one statement', async () => {
    const entries = [
      { action: AuditLog.ACTIONS.USER_CREATED, userId: USER_ID, details: { role: 'user' } },
      { action: AuditLog.ACTIONS.USER_DELETED, userId: USER_ID },
    ];

    await AuditLog.record(client, { actorId: ACTOR_ID }, entries);

    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls[0][1][0]).toBe(ACTOR_ID);
    expect(savedRows()).toEqual(entries);
  });

  it('marks every change of an import and keeps the other details', async () => {
    await AuditLog.record(client, { actorId: ACTOR_ID, source: 'import' }, [
      { action: AuditLog.ACTIONS.USER_CREATED, userId: USER_ID, details: { role: 'user' } },
      { action: AuditLog.ACTIONS.MEMBER_ADDED, userId: USER_ID },
    ]);

    expect(savedRows().map((r) => r.details)).toEqual([{ role: 'user', source: 'import' }, { source: 'import' }]);
  });
});
