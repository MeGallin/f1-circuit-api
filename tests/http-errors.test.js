import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { errorHandler } from '../src/middleware/http.js';
import { ApiError } from '../src/errors/api-error.js';
import { appFixture } from './helpers.js';

function handle(error, headersSent = false) {
  const calls = { statuses: [], bodies: [], delegated: [], logs: [] };
  const response = {
    headersSent,
    status(value) {
      calls.statuses.push(value);
      return this;
    },
    json(value) {
      calls.bodies.push(value);
    },
  };
  errorHandler({ error: (...args) => calls.logs.push(args) })(
    error,
    { requestId: 'fixture' },
    response,
    (value) => calls.delegated.push(value),
  );
  return calls;
}

test('headers already sent delegates the same error without attempting a second response', () => {
  const error = new Error('Synthetic stream failure');
  const calls = handle(error, true);
  assert.deepEqual(calls.delegated, [error]);
  assert.deepEqual(calls.statuses, []);
  assert.deepEqual(calls.bodies, []);
});

for (const type of [
  'charset.unsupported',
  'encoding.unsupported',
  'request.size.invalid',
  'entity.parse.failed',
  'entity.too.large',
]) {
  test(`known JSON parser ${type} returns the existing safe400 body`, () => {
    const calls = handle(
      Object.assign(new Error('private request payload'), { type, status: 415 }),
    );
    assert.deepEqual(calls.statuses, [400]);
    assert.deepEqual(calls.bodies, [
      {
        error: {
          code: 'INVALID_REQUEST',
          message: 'Invalid JSON request body.',
          requestId: 'fixture',
          details: [],
        },
      },
    ]);
    assert.ok(!JSON.stringify(calls.bodies).includes('private'));
  });
}

test('only a router URIError with status400 gets the safe malformed-path classification', () => {
  const calls = handle(Object.assign(new URIError('private encoded path'), { status: 400 }));
  assert.deepEqual(calls.statuses, [400]);
  assert.equal(calls.bodies[0].error.code, 'INVALID_REQUEST');
  assert.equal(calls.bodies[0].error.message, 'Invalid request.');
});

for (const error of [
  Object.assign(new Error('private unknown input'), { status: 400 }),
  Object.assign(new URIError('private internal URI error'), { status: 500 }),
  Object.assign(new Error('private bad type'), { type: 'arbitrary', status: 413 }),
]) {
  test(`unknown error remains sanitized500 (${error.name}/${error.status})`, () => {
    const calls = handle(error);
    assert.deepEqual(calls.statuses, [500]);
    assert.deepEqual(calls.bodies, [
      {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'The request could not be completed.',
          requestId: 'fixture',
          details: [],
        },
      },
    ]);
  });
}

test('explicit ApiError contract remains intact', () => {
  const calls = handle(
    new ApiError(409, 'SNAPSHOT_EXPIRED', 'Restart this view using a current snapshot.'),
  );
  assert.deepEqual(calls.statuses, [409]);
  assert.equal(calls.bodies[0].error.code, 'SNAPSHOT_EXPIRED');
});

test('Express malformed encoded paths return a sanitized400 instead of500', async () => {
  const { app } = appFixture();
  const result = await request(app).get('/api/v1/drivers/%E0%A4%A').expect(400);
  assert.equal(result.body.error.code, 'INVALID_REQUEST');
  assert.equal(result.body.error.message, 'Invalid request.');
  assert.ok(!JSON.stringify(result.body).includes('%E0'));
});

test('Express unsupported charset/encoding preserve safe parser failure contract', async () => {
  const { app } = appFixture();
  for (const headers of [
    { 'Content-Type': 'application/json; charset=iso-8859-1' },
    { 'Content-Type': 'application/json', 'Content-Encoding': 'unsupported' },
  ]) {
    const result = await request(app).post('/api/v1/questions').set(headers).send('{}').expect(400);
    assert.equal(result.body.error.code, 'INVALID_REQUEST');
    assert.equal(result.body.error.message, 'Invalid JSON request body.');
    assert.deepEqual(result.body.error.details, []);
  }
});
