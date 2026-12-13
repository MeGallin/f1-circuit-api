import test from 'node:test';
import assert from 'node:assert/strict';
import { validation } from '../src/middleware/validate.js';
import { operations } from '../src/schemas/contract.js';
import { ReadService } from '../src/services/read.service.js';
import { MemoryRepository, sessionId } from './helpers.js';

const stamp = (fraction = '') => `2024-01-01T12:00:00${fraction}Z`;
function validate(from, to, operationId = 'getWeather') {
  const req = {
    query: {
      from,
      to,
      ...(operationId === 'getWeather' ? {} : { driverId: 'driver:example-one' }),
    },
    params: { sessionId },
  };
  let error;
  validation(operations.find((operation) => operation.operationId === operationId))(
    req,
    {},
    (value) => {
      error = value;
    },
  );
  return error;
}

for (const [from, to, valid] of [
  [stamp(), stamp('.000'), true],
  [stamp('.0'), stamp(), true],
  [stamp('.0001'), stamp('.0001000'), true],
  [stamp('.0002'), stamp('.0001'), false],
  [stamp('.0001'), stamp(), false],
  ['2024-01-01T12:00:00+00:00', stamp(), false],
  ['2024-02-30T12:00:00Z', stamp(), false],
]) {
  test(`UTC bound order ${from} to ${to}`, () => assert.equal(!validate(from, to), valid));
}

for (const operation of ['getTelemetry', 'getLocation']) {
  for (const [from, to, valid] of [
    [stamp(), '2024-01-01T12:02:00.0000Z', true],
    [stamp('.0001'), '2024-01-01T12:02:00.0001Z', true],
    [stamp('.0001'), '2024-01-01T12:02:00.0002Z', false],
    [stamp('.9999'), '2024-01-01T12:02:01Z', false],
  ]) {
    test(`${operation} exact 120s limit ${from} to ${to}`, () =>
      assert.equal(!validate(from, to, operation), valid));
  }
}

for (const [bounds, expected] of [
  [{ from: stamp(), to: stamp('.000') }, ['plain', 'zero']],
  [{ from: stamp('.0001'), to: stamp('.0002') }, ['low', 'high']],
  [{ from: stamp('.0001000'), to: stamp('.0002000') }, ['low', 'high']],
  [{ from: stamp('.0001') }, ['low', 'high', 'later']],
  [{ to: stamp('.0002') }, ['plain', 'zero', 'low', 'high']],
]) {
  test(`timestamp rows respect inclusive exact bounds ${JSON.stringify(bounds)}`, async () => {
    const repo = new MemoryRepository();
    repo.sets.set(`weather:${sessionId}`, {
      items: [
        { id: 'plain', timestamp: stamp() },
        { id: 'zero', timestamp: stamp('.0') },
        { id: 'low', timestamp: stamp('.0001') },
        { id: 'high', timestamp: stamp('.0002') },
        { id: 'later', timestamp: stamp('.0003') },
        { id: 'missing' },
        { id: 'invalid', timestamp: 'not-a-date' },
        { id: 'bad-day', timestamp: '2024-02-30T12:00:00Z' },
      ],
      coverage: 'partial',
      verification: 'source-only',
    });
    const response = await new ReadService(repo).read(
      operations.find((op) => op.operationId === 'getWeather'),
      { params: { sessionId }, query: bounds },
    );
    assert.deepEqual(
      response.body.data.items.map((row) => row.id),
      expected,
    );
  });
}

test('calendar date-only bounds remain inclusive', async () => {
  const repo = new MemoryRepository();
  const event = repo.sets.get('events:2024').items[0];
  const date = event.schedule.date;
  const response = await new ReadService(repo).read(
    operations.find((op) => op.operationId === 'getCalendar'),
    { params: { year: 2024 }, query: { from: date, to: date } },
  );
  assert.deepEqual(
    response.body.data.items.map((row) => row.id),
    [event.id],
  );
});
