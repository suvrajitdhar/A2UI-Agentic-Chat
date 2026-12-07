// Server-Sent Events channel. Each A2UI message is one `event: a2ui` with a single-line JSON `data:`,
// which the Compose client can hand straight to A2uiJsonMessageParser.
//
// Events:  a2ui   – one A2UI v0.9 server->client message
//          text   – {"text": "..."} assistant chat bubble
//          status – {"text": "..."} transient progress hint ("Thinking…")
//          error  – {"message": "..."} turn failed
//          done   – {"sessionId": "..."} turn complete; the server closes the stream
import { applyToSession } from './session.js';
import { validateServerMessage, messageKind, surfaceIdOf, BASIC_CATALOG_ID, updateDataModel } from './a2ui.js';
import { stringListPaths, coerceDataModelValue, readPointer } from './bindings.js';
import { logger, clip } from './log.js';

const HEARTBEAT_MS = 15_000;
// LOG_SSE=1 prints every outgoing SSE event to the console; LOG_SSE=pretty pretty-prints the JSON.
const LOG_SSE = (process.env.LOG_SSE ?? '').toLowerCase();

export function openSse(req, res, session) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Session-Id': session.id,
  });
  res.write(': connected\n\n');

  const abort = new AbortController();
  const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
  res.on('close', () => { clearInterval(heartbeat); abort.abort(); });

  const log = logger('sse', session.id);
  const stats = { events: 0, a2ui: 0, rejected: 0 };
  let seq = 0;
  const write = (event, data) => {
    if (res.writableEnded || abort.signal.aborted) {
      log.debug(`dropped "${event}" event: client already disconnected`);
      return false;
    }
    res.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    stats.events++;
    if (event === 'error') log.warn(`#${seq} error sent to app: ${data.message}`);
    if (LOG_SSE && LOG_SSE !== '0' && LOG_SSE !== 'false') {
      const body = LOG_SSE === 'pretty' ? JSON.stringify(data, null, 2) : JSON.stringify(data);
      log.info(`#${seq} ${event}: ${body}`);
    }
    return true;
  };

  return {
    signal: abort.signal,
    get closed() { return abort.signal.aborted || res.writableEnded; },
    /** Counters for the end-of-turn log line. */
    stats,
    text: (text) => write('text', { text }),
    status: (text) => write('status', { text }),

    /**
     * Validates, sends and mirrors an A2UI message. Returns {ok, errors}.
     * `skipValidation` exists only so the self-healing demo can ship a deliberately broken component.
     */
    a2ui(msg, { owner = 'llm', skipValidation = false } = {}) {
      const kind = messageKind(msg);
      const sid = surfaceIdOf(msg);
      const surface = session.surfaces.get(sid);
      const reject = (errors) => {
        stats.rejected++;
        log.warn(`rejected ${kind ?? 'unknown'} for surface "${sid}" (${owner}): ${errors.join('; ')}`);
        if (log.debugEnabled) log.debug('rejected message:', clip(msg, 2000));
        return { ok: false, errors };
      };
      if (kind && kind !== 'createSurface' && !surface) {
        return reject([`surface "${sid}" does not exist; send createSurface first`]);
      }
      if (kind === 'createSurface' && surface) {
        return reject([`surface "${sid}" already exists; use updateComponents or deleteSurface first`]);
      }
      // Data written for a ChoicePicker must be a string array; wrap scalars ("orlando" -> ["orlando"]).
      if (kind === 'updateDataModel' && surface && 'value' in msg.updateDataModel) {
        const body = msg.updateDataModel;
        const { value, fixed } = coerceDataModelValue(body.path ?? '/', body.value, stringListPaths(surface.components.values()));
        if (fixed.length) {
          log.warn(`surface "${sid}": wrapped scalar value(s) in an array for ChoicePicker binding(s) ${fixed.join(', ')}`);
          msg = { ...msg, updateDataModel: { ...body, value } };
        }
      }
      const catalogId = kind === 'createSurface' ? msg.createSurface.catalogId : surface?.catalogId;
      if (!skipValidation) {
        const v = validateServerMessage(msg, { catalogId: catalogId ?? BASIC_CATALOG_ID });
        if (!v.ok) return reject(v.errors);
      }
      if (!write('a2ui', msg)) return { ok: false, errors: ['client disconnected'] };
      stats.a2ui++;
      applyToSession(session, msg, owner);
      // The other order: a ChoicePicker bound to data that already holds a scalar. Send the fixed value.
      if (kind === 'updateComponents' && surface) {
        for (const path of stringListPaths(msg.updateComponents.components ?? [])) {
          const current = readPointer(surface.dataModel, path);
          if (typeof current !== 'string' && typeof current !== 'number' && typeof current !== 'boolean') continue;
          log.warn(`surface "${sid}": ${path} holds a scalar but is bound to a ChoicePicker; sending [${JSON.stringify(String(current))}]`);
          const fix = updateDataModel(sid, path, [String(current)]);
          if (write('a2ui', fix)) { stats.a2ui++; applyToSession(session, fix, owner); }
        }
      }
      return { ok: true, errors: [] };
    },

    error: (message) => write('error', { message }),
    done() {
      write('done', { sessionId: session.id });
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    },
  };
}

export const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});
