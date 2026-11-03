/** Validate only the empty-input startup query used by the runtime verifier. */
export async function verifyQoderStartup(query, sdk, workerVersion) {
  try {
    await query.initializationResult();
  } catch (error) {
    // SDK 1.0.58 rejects initialize through its typed control response before
    // exposing any messages. No user input is submitted by the verifier.
    if (typeof sdk.ControlRequestError === 'function'
      && error instanceof sdk.ControlRequestError
      && error.code === 'access_token_invalid'
      && error.retryable === false) return 'token_rejected';
    // A typed initialization error can also retain the zero-turn terminal result.
    if (typeof sdk.QoderCliInitializationError === 'function'
      && error instanceof sdk.QoderCliInitializationError
      && isTokenRejection(error.result)) return 'token_rejected';
    throw error;
  }
  for await (const message of query) {
    if (message.type === 'system' && message.subtype === 'init') {
      if (message.qodercli_version !== workerVersion
        || message.protocol_version !== sdk.WIRE_PROTOCOL_VERSION) {
        throw new Error('Worker initialization version mismatch');
      }
      return 'initialized';
    }
    if (message.type === 'result') {
      if (isTokenRejection(message)) return 'token_rejected';
      throw new Error('Unexpected Worker startup result');
    }
  }
  throw new Error('Worker closed without an initialization or explicit token rejection');
}

function isTokenRejection(message) {
  return message?.type === 'result' && message.is_error === true
    && message.terminal_reason === 'access_token_invalid' && message.num_turns === 0;
}
