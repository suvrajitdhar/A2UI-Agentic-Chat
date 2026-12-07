// Turns provider SDK errors into one readable line for the app, and structured details for the log.
//
// Gemini (@google/genai) puts the API's JSON body into `err.message`, sometimes nested twice:
//   {"error":{"message":"{\n \"error\": {\"code\": 400, \"message\": \"Request contains…\", \"status\": \"INVALID_ARGUMENT\"}}","code":400,"status":"Bad Request"}}
// Anthropic (@anthropic-ai/sdk) exposes `err.status` and `err.error.error.{type,message}`.

/** Parses JSON-in-a-string (possibly nested) down to the innermost {code?, status?, message}. */
function unwrapJsonMessage(text) {
  let current = { message: text };
  for (let depth = 0; depth < 3 && typeof current.message === 'string'; depth++) {
    const start = current.message.indexOf('{');
    if (start < 0) break;
    let parsed;
    try { parsed = JSON.parse(current.message.slice(start)); } catch { break; }
    const inner = parsed?.error ?? parsed;
    if (!inner || typeof inner !== 'object' || inner.message === undefined) break;
    current = {
      code: inner.code ?? current.code,
      // Prefer the API's symbolic status (INVALID_ARGUMENT) over the HTTP reason (Bad Request).
      status: (typeof inner.status === 'string' && inner.status.includes('_')) ? inner.status : (current.status ?? inner.status),
      message: inner.message,
    };
  }
  return current;
}

/**
 * @param {unknown} err the error thrown by a provider's streamText
 * @param {{ name: string, model: string }} provider
 * @returns {{ userMessage: string, details: Record<string, unknown> }}
 *   userMessage: shown in the app, e.g. "gemini rejected the request (400 INVALID_ARGUMENT): Request contains an invalid argument."
 *   details: everything useful for the server log
 */
export function describeProviderError(err, provider) {
  const e = /** @type {any} */ (err ?? {});
  const httpStatus = typeof e.status === 'number' ? e.status : undefined;

  let code = httpStatus;
  let status;
  let message;
  if (e.error?.error?.message) { // Anthropic APIError
    status = e.error.error.type;
    message = e.error.error.message;
  } else {
    const inner = unwrapJsonMessage(String(e.message ?? e));
    code = inner.code ?? code;
    status = inner.status;
    message = inner.message;
  }

  const label = [code, status].filter(Boolean).join(' ');
  const userMessage = code
    ? `${provider.name} rejected the request${label ? ` (${label})` : ''}: ${message}`
    : `${provider.name} failed: ${message}`;

  return {
    userMessage,
    details: {
      provider: provider.name,
      model: provider.model,
      httpStatus,
      code,
      status,
      message,
      requestId: e.request_id ?? e.requestID ?? e.headers?.['request-id'] ?? undefined,
      name: e.name,
    },
  };
}
