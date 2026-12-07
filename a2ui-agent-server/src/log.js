// Minimal leveled logger for the server console.
//
//   LOG_LEVEL = debug | info (default) | warn | error
//
// Lines look like:   23:41:07.512 INFO  [llm 3f2a9c1e] gemini/gemini-3.5-flash-lite first chunk after 812ms
// The bracketed scope is "<area> <first 8 chars of the session id>" so one turn can be followed with grep.
// Never log secrets: API keys stay out of every message, including the startup config summary.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[(process.env.LOG_LEVEL ?? '').toLowerCase()] ?? LEVELS.info;

const time = () => new Date().toISOString().slice(11, 23); // HH:mm:ss.SSS (UTC)

function write(level, scope, args) {
  if (LEVELS[level] < threshold) return;
  const prefix = `${time()} ${level.toUpperCase().padEnd(5)} [${scope}]`;
  const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  sink(prefix, ...args);
}

/**
 * Creates a logger for one area of the server, optionally bound to a session.
 *
 * @param {string} area e.g. "http", "turn", "llm", "sse"
 * @param {string} [sessionId] full session id; only the first 8 characters are printed
 */
export function logger(area, sessionId) {
  const scope = sessionId ? `${area} ${sessionId.slice(0, 8)}` : area;
  return {
    debug: (...args) => write('debug', scope, args),
    info: (...args) => write('info', scope, args),
    warn: (...args) => write('warn', scope, args),
    error: (...args) => write('error', scope, args),
    /** Whether debug output is on, to skip building expensive debug strings. */
    get debugEnabled() { return threshold <= LEVELS.debug; },
  };
}

/** Shortens long strings for log lines: "first N chars… (+M chars)". */
export function clip(text, max = 300) {
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  if (s == null) return String(s);
  return s.length <= max ? s : `${s.slice(0, max)}… (+${s.length - max} chars)`;
}
