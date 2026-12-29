'use strict';

const { buildTestServer, closeTestServer } = require('./helpers/server');

let app;

beforeAll(async () => {
  app = await buildTestServer();
});

afterAll(async () => {
  await closeTestServer(app);
});

// The production Docker health check calls this path without a token.
describe('GET /health', () => {
  it('returns 200 without authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).status).toBe('ok');
  });
});
