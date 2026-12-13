import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { ProviderHttp } from '../src/providers/http-client.js';

const epoch = Date.parse('2026-12-12T12:00:00Z');

function clockFixture(t, { automatic = false } = {}) {
  let now = epoch;
  const waits = [];
  const pending = new Set();
  t.mock.method(Date, 'now', () => now);
  const wait = (ms, _value, { signal } = {}) => {
    waits.push(ms);
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!ms || automatic) {
      now += ms;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = {
        finish() {
          pending.delete(entry);
          signal?.removeEventListener('abort', abort);
          now += ms;
          resolve();
        },
      };
      const abort = () => {
        pending.delete(entry);
        reject(signal.reason);
      };
      signal?.addEventListener('abort', abort, { once: true });
      pending.add(entry);
    });
  };
  return { waits, wait, now: () => now, release: () => [...pending][0]?.finish() };
}

async function queuedWait(clock, count) {
  for (let turn = 0; turn < 20 && clock.waits.length < count; turn++) await setImmediate();
  assert.equal(clock.waits.length, count, 'queued request reaches its injectable wait');
}

for (const status of [429, 503]) {
  for (const format of ['seconds', 'http-date']) {
    test(`final ${status} ${format} delays only the immediately queued GET`, async (t) => {
      const clock = clockFixture(t);
      const controller = new AbortController();
      t.after(() => controller.abort());
      const calls = [];
      let cancelled = 0;
      const http = new ProviderHttp({
        baseUrl: 'https://example.invalid/',
        maxAttempts: 1,
        maxRetryAfterMs: 5000,
        intervalMs: 1000,
        wait: clock.wait,
        fetcher: async (url) => {
          calls.push({ path: url.pathname, at: clock.now() });
          return calls.length === 1
            ? {
                status,
                headers: new Headers({
                  'Retry-After': format === 'seconds' ? '5' : new Date(epoch + 5000).toUTCString(),
                }),
                body: { cancel: async () => cancelled++ },
              }
            : new Response('{"ok":true}');
        },
      });
      const failure = assert.rejects(http.get('limited?private=value'), {
        code: 'PROVIDER_UNAVAILABLE',
        message: `Provider temporarily unavailable (HTTP ${status}). (limited)`,
      });
      let settled = false;
      const next = http.get('next', { signal: controller.signal }).finally(() => {
        settled = true;
      });
      next.catch(() => {});
      await failure;
      assert.equal(clock.now(), epoch, 'final caller is not held for Retry-After');
      assert.equal(cancelled, 1);
      await queuedWait(clock, 2);
      assert.deepEqual(clock.waits, [0, 5000]);
      assert.equal(settled, false);
      assert.equal(calls.length, 1, 'no unsolicited retry or early successor');
      clock.release();
      assert.equal((await next).payload.ok, true);
      assert.deepEqual(calls, [
        { path: '/limited', at: epoch },
        { path: '/next', at: epoch + 5000 },
      ]);
    });
  }
}

test('a later final attempt retains its own delay without adding another retry', async (t) => {
  const clock = clockFixture(t, { automatic: true });
  let calls = 0;
  const http = new ProviderHttp({
    baseUrl: 'https://example.invalid/',
    intervalMs: 1000,
    maxAttempts: 2,
    maxRetryAfterMs: 5000,
    wait: clock.wait,
    fetcher: async () => {
      calls++;
      return calls < 3
        ? new Response(null, { status: 503, headers: { 'Retry-After': calls === 1 ? '0' : '5' } })
        : new Response('{"ok":true}');
    },
  });
  const failure = assert.rejects(http.get('limited'), { code: 'PROVIDER_UNAVAILABLE' });
  const next = http.get('next');
  await failure;
  await next;
  assert.deepEqual(clock.waits, [0, 1000, 5000]);
  assert.equal(calls, 3);
});

for (const header of [
  null,
  'invalid-date',
  '9999999999999999999999999999',
  '6',
  new Date(epoch + 6000).toUTCString(),
  new Date(epoch - 5000).toUTCString(),
]) {
  test(`invalid, expired or over-bound final header keeps the normal interval: ${header}`, async (t) => {
    const clock = clockFixture(t, { automatic: true });
    let calls = 0;
    const http = new ProviderHttp({
      baseUrl: 'https://example.invalid/',
      intervalMs: 1000,
      maxAttempts: 1,
      maxRetryAfterMs: 5000,
      wait: clock.wait,
      fetcher: async () =>
        ++calls === 1
          ? new Response(null, { status: 429, headers: header ? { 'Retry-After': header } : {} })
          : new Response('{"ok":true}'),
    });
    const failure = assert.rejects(http.get('limited'), { code: 'PROVIDER_UNAVAILABLE' });
    const next = http.get('next');
    await failure;
    await next;
    assert.deepEqual(clock.waits, [0, 1000]);
    assert.equal(calls, 2);
  });
}

test('nonfinal over-limit errors remain unchanged and do not poison the next GET', async (t) => {
  const clock = clockFixture(t, { automatic: true });
  let calls = 0;
  const http = new ProviderHttp({
    baseUrl: 'https://example.invalid/',
    intervalMs: 1000,
    maxAttempts: 2,
    maxRetryAfterMs: 5000,
    wait: clock.wait,
    fetcher: async () =>
      ++calls === 1
        ? new Response(null, { status: 429, headers: { 'Retry-After': '6' } })
        : new Response('{"ok":true}'),
  });
  const failure = assert.rejects(http.get('limited'), { code: 'PROVIDER_RETRY_LIMIT' });
  const next = http.get('next');
  await failure;
  await next;
  assert.deepEqual(clock.waits, [0, 1000]);
  assert.equal(calls, 2);
});

test('aborting a retained-delay wait releases the queue without fetching the cancelled GET', async (t) => {
  const clock = clockFixture(t);
  const controller = new AbortController();
  const cleanup = new AbortController();
  t.after(() => {
    controller.abort();
    cleanup.abort();
  });
  const calls = [];
  const http = new ProviderHttp({
    baseUrl: 'https://example.invalid/',
    intervalMs: 1000,
    maxAttempts: 1,
    maxRetryAfterMs: 5000,
    wait: clock.wait,
    fetcher: async (url) => {
      calls.push(url.pathname);
      return calls.length === 1
        ? new Response(null, { status: 503, headers: { 'Retry-After': '5' } })
        : new Response('{"ok":true}');
    },
  });
  const failure = assert.rejects(http.get('limited'), { code: 'PROVIDER_UNAVAILABLE' });
  const cancelled = assert.rejects(http.get('cancelled', { signal: controller.signal }), {
    code: 'PROVIDER_TIMEOUT',
  });
  await failure;
  await queuedWait(clock, 2);
  assert.equal(clock.waits[1], 5000);
  controller.abort(new DOMException('Cancelled fixture', 'AbortError'));
  await cancelled;
  const next = http.get('next', { signal: cleanup.signal });
  next.catch(() => {});
  await queuedWait(clock, 3);
  assert.equal(clock.waits[2], 5000);
  clock.release();
  assert.equal((await next).payload.ok, true);
  assert.deepEqual(calls, ['/limited', '/next']);
});
