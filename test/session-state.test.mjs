import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applySessionStateRpc,
  createSessionState,
  DEFAULT_MAX_STATE_BYTES,
  DEFAULT_MAX_STATE_KEYS,
  SessionStateLimitError,
  STATE_LIMIT_EXCEEDED,
} from '../src/session-state.mjs';

test('createSessionState enforces JSON-safe cloning, prototype safety, key validation, and deterministic RAM limits', () => {
  assert.equal(DEFAULT_MAX_STATE_KEYS, 64);
  assert.equal(DEFAULT_MAX_STATE_BYTES, 2 * 1024 * 1024);

  const state = createSessionState({ maxKeys: 3, maxTotalBytes: 64 });
  assert.equal(Object.isFrozen(state), true);
  assert.deepEqual(Object.keys(state).sort(), ['clear', 'delete', 'get', 'keys', 'set']);

  // Cloning prevents mutation aliasing in both directions.
  const input = { nested: [1, 2] };
  state.set('a', input);
  input.nested.push(999);
  const firstRead = state.get('a');
  assert.deepEqual(firstRead, { nested: [1, 2] });
  firstRead.nested.push(888);
  assert.deepEqual(state.get('a'), { nested: [1, 2] });

  // Prototype-special keys work without polluting Object.prototype.
  state.set('__proto__', { safe: true });
  assert.deepEqual(state.get('__proto__'), { safe: true });
  assert.equal(({}).safe, undefined);
  assert.deepEqual(state.keys(), ['a', '__proto__']);

  // Missing key returns undefined; delete returns boolean.
  assert.equal(state.get('missing'), undefined);
  assert.equal(state.delete('missing'), false);

  // maxKeys limit: 3rd key fits, 4th rejects deterministically; overwriting existing key succeeds.
  state.set('c', 1);
  assert.throws(
    () => state.set('d', 2),
    (err) => err instanceof SessionStateLimitError
      && err instanceof RangeError
      && err.code === STATE_LIMIT_EXCEEDED
      && /maxKeys/.test(err.message),
  );
  state.set('c', 2);
  assert.equal(state.get('c'), 2);

  // maxTotalBytes limit preserves existing value on failed overwrite and frees bytes on delete.
  assert.throws(
    () => state.set('c', 'x'.repeat(100)),
    (err) => err instanceof SessionStateLimitError && err.code === STATE_LIMIT_EXCEEDED && /maxTotalBytes/.test(err.message),
  );
  assert.equal(state.get('c'), 2, 'failed overwrite must leave previous value intact');

  assert.equal(state.delete('a'), true);
  assert.equal(state.get('a'), undefined);
  state.set('d', 'ok');
  assert.equal(state.get('d'), 'ok');

  // Invalid keys and non-JSON-serializable values fail with TypeError.
  assert.throws(() => state.get(''), TypeError);
  assert.throws(() => state.get(123), TypeError);
  assert.throws(() => state.set('', 1), TypeError);
  assert.throws(() => state.delete(null), TypeError);
  assert.throws(() => state.set('u', undefined), TypeError);
  assert.throws(() => state.set('fn', () => {}), TypeError);
  assert.throws(() => state.set('bi', 1n), TypeError);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => state.set('cyc', cyclic), TypeError);

  // Bounded RPC adapter enforces identical limits and rejects unsupported ops / invalid JSON.
  applySessionStateRpc(state, { op: 'clear' });
  assert.deepEqual(applySessionStateRpc(state, { op: 'keys' }), { keys: [] });
  assert.deepEqual(applySessionStateRpc(state, { op: 'get', key: 'x' }), { found: false });
  applySessionStateRpc(state, { op: 'set', key: 'x', valueJson: '{"n":7}' });
  assert.deepEqual(applySessionStateRpc(state, { op: 'get', key: 'x' }), { found: true, valueJson: '{"n":7}' });
  assert.throws(() => applySessionStateRpc(state, { op: 'set', key: 'bad', valueJson: '{' }), TypeError);
  assert.throws(
    () => applySessionStateRpc(state, { op: 'set', key: 'big', valueJson: '{'.repeat(100) }),
    SessionStateLimitError,
  );
  assert.throws(() => applySessionStateRpc(state, { op: 'eval' }), TypeError);
  assert.deepEqual(applySessionStateRpc(state, { op: 'delete', key: 'x' }), { deleted: true });

  state.clear();
  assert.deepEqual(state.keys(), []);
  assert.equal(state.get('d'), undefined);
});
