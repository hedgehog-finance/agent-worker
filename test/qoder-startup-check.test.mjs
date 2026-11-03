import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyQoderStartup } from '../scripts/qoder-startup-check.mjs';

class ControlRequestError extends Error {
  constructor(code, retryable = false) {
    super('Synthetic rejection');
    this.code = code;
    this.retryable = retryable;
  }
}
class QoderCliInitializationError extends Error {
  constructor(result) { super('Synthetic initialization failure'); this.result = result; }
}
const sdk = { ControlRequestError, QoderCliInitializationError, WIRE_PROTOCOL_VERSION: '1.5.0' };
const rejection = { type: 'result', is_error: true, terminal_reason: 'access_token_invalid', num_turns: 0 };
const init = { type: 'system', subtype: 'init', qodercli_version: '1.1.81', protocol_version: '1.5.0' };
function query(messages, error) {
  return {
    initializationResult: async () => { if (error) throw error; return {}; },
    async *[Symbol.asyncIterator]() { yield* messages; },
  };
}

test('accepts the typed control rejection without consuming messages', async () => {
  const value = query([], new ControlRequestError('access_token_invalid'));
  value[Symbol.asyncIterator] = () => { throw new Error('Failed initialization must not be consumed'); };
  assert.equal(await verifyQoderStartup(value, sdk, '1.1.81'), 'token_rejected');
});

test('accepts a version-matched native initialization', async () => {
  assert.equal(await verifyQoderStartup(query([init]), sdk, '1.1.81'), 'initialized');
});

test('accepts an explicit zero-turn terminal rejection', async () => {
  assert.equal(await verifyQoderStartup(query([rejection]), sdk, '1.1.81'), 'token_rejected');
});

test('accepts a typed initialization error retaining a zero-turn rejection', async () => {
  assert.equal(await verifyQoderStartup(query([], new QoderCliInitializationError(rejection)), sdk, '1.1.81'), 'token_rejected');
});

for (const [name, error] of [
  ['authentication-like text', new Error('The provided access token was rejected by the API')],
  ['forged control error', Object.assign(new Error('forged type'), { name: 'ControlRequestError', code: 'access_token_invalid', retryable: false })],
  ['control timeout', new ControlRequestError('CONTROL_REQUEST_TIMEOUT')],
  ['retryable rejection', new ControlRequestError('access_token_invalid', true)],
  ['network error', new ControlRequestError('network_error')],
  ['nonzero-turn initialization error', new QoderCliInitializationError({ ...rejection, num_turns: 1 })],
]) {
  test(`rejects ${name}`, async () => {
    await assert.rejects(verifyQoderStartup(query([], error), sdk, '1.1.81'), (actual) => actual === error);
  });
}

for (const [name, messages, expected] of [
  ['missing evidence', [], /closed/],
  ['wrong Worker version', [{ ...init, qodercli_version: '1.1.49' }], /version mismatch/],
  ['wrong wire version', [{ ...init, protocol_version: '2.0.0' }], /version mismatch/],
  ['nonzero-turn terminal rejection', [{ ...rejection, num_turns: 1 }], /Unexpected/],
  ['unexpected terminal result', [{ ...rejection, terminal_reason: 'network_error' }], /Unexpected/],
]) {
  test(`rejects ${name}`, async () => {
    await assert.rejects(verifyQoderStartup(query(messages), sdk, '1.1.81'), expected);
  });
}
