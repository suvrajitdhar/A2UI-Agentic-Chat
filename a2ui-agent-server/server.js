// A2UI v0.9 agent server (POC) for a Jetpack Compose A2UI client.
//
//   POST /api/agent/chat   {sessionId?, text, mode?, metadata?}     -> text/event-stream
//   POST /api/agent/event  {sessionId, message, mode?, metadata?}   -> text/event-stream
//        message = {"version":"v0.9","action":{...}} | {"version":"v0.9","error":{...}}
//        mode    = "mock" | "hybrid" | "llm" (optional; overrides AGENT_MODE for this session)
//   GET  /health
//
// metadata (sent with every request, per the A2UI spec):
//   a2uiClientCapabilities: {"v0.9": {"supportedCatalogIds": [...], "inlineCatalogs": [...]}}
//   a2uiClientDataModel:    {"version": "v0.9", "surfaces": {...}}  or (androidx.a2ui) {"v0.9": {"surfaces": {...}}}
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { BASIC_CATALOG_ID, validateClientMessage } from './src/a2ui.js';
import { getSession } from './src/session.js';
import { openSse } from './src/sse.js';
import {
  handleChat, handleAction, handleClientError, resolveMode, AGENT_MODES, DEFAULT_MODE,
} from './src/agent/index.js';
import { llmAvailable, llmInfo, llmSettings } from './src/agent/llm.js';
import { logger, clip } from './src/log.js';

const log = logger('server');

const app = express();
app.use(cors({ exposedHeaders: ['X-Session-Id'] }));
app.use(express.json({ limit: '256kb' }));
// One line per request when it finishes: status, duration, session, and what was asked.
// For the SSE endpoints "finish" is when the turn's stream closes, so the duration is the whole turn.
app.use((req, res, next) => {
  if (!req.path.startsWith('/api')) return next();
  const started = Date.now();
  const httpLog = logger('http', req.body?.sessionId);
  const what = req.body?.text !== undefined ? `text=${JSON.stringify(clip(req.body.text, 120))}`
    : req.body?.message?.action ? `action=${req.body.message.action.name} surface=${req.body.message.action.surfaceId}`
      : req.body?.message?.error ? `clientError=${req.body.message.error.code}` : '';
  httpLog.info(`--> ${req.method} ${req.path} mode=${req.body?.mode ?? '-'} ${what} from ${req.ip}`);
  if (httpLog.debugEnabled) httpLog.debug('request body:', clip(req.body, 4000));
  res.on('finish', () => {
    const line = `<-- ${req.method} ${req.path} ${res.statusCode} in ${Date.now() - started}ms`;
    if (res.statusCode >= 400) httpLog.warn(line); else httpLog.info(line);
  });
  res.on('close', () => {
    if (!res.writableFinished) httpLog.warn(`client closed ${req.method} ${req.path} after ${Date.now() - started}ms`);
  });
  next();
});

app.get('/health', (_req, res) => res.json({
  ok: true,
  mode: DEFAULT_MODE,
  modes: AGENT_MODES,
  llm: llmAvailable(),
  llmProvider: llmInfo()?.provider ?? null,
  llmModel: llmInfo()?.model ?? null,
  basicCatalogId: BASIC_CATALOG_ID,
}));

/** Opens the SSE stream, runs the turn, and always terminates the stream with done/error. */
async function runTurn(req, res, fn) {
  const session = getSession(req.body.sessionId, req.body.metadata);
  // The mode chosen in the app wins; otherwise keep the session's mode, else the server default.
  session.mode = req.body.mode ? resolveMode(req.body.mode) : (session.mode ?? DEFAULT_MODE);
  syncClientDataModel(session, req.body.metadata);
  const out = openSse(req, res, session);
  const turnLog = logger('turn', session.id);
  turnLog.info(`start: mode=${session.mode} surfaces=[${[...session.surfaces.keys()].join(', ')}] history=${session.history.length}`);
  try {
    await fn(session, out);
  } catch (err) {
    // The message goes to the app as-is (LLM errors are already made readable in llm.js);
    // the stack and the cause stay in the server log.
    turnLog.error('failed:', err?.message ?? err);
    if (err?.stack) turnLog.debug(err.stack);
    out.error(err?.message ?? 'Agent failed');
  } finally {
    out.done();
    turnLog.info(`end: ${out.stats.events} SSE events (${out.stats.a2ui} A2UI, ${out.stats.rejected} rejected)`);
  }
}

// With sendDataModel: true, the client attaches each surface's data model; keep the mirror current.
// Accepts the spec shape {version, surfaces} and the androidx.a2ui shape {"v0.9": {surfaces}}.
function syncClientDataModel(session, metadata) {
  const dm = metadata?.a2uiClientDataModel;
  const surfaces = dm?.surfaces ?? dm?.['v0.9']?.surfaces ?? {};
  for (const [sid, model] of Object.entries(surfaces)) {
    const surface = session.surfaces.get(sid);
    if (surface && model && typeof model === 'object') surface.dataModel = model;
  }
}

app.post('/api/agent/chat', (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) return res.status(400).json({ error: '"text" is required' });
  return runTurn(req, res, (session, out) => handleChat(session, text, out));
});

app.post('/api/agent/event', (req, res) => {
  const message = req.body?.message;
  const v = validateClientMessage(message);
  if (!v.ok) {
    logger('http', req.body?.sessionId).warn('invalid A2UI client message:', v.errors, clip(message, 1000));
    return res.status(400).json({ error: 'Invalid A2UI client message', details: v.errors });
  }
  return runTurn(req, res, (session, out) => (message.action
    ? handleAction(session, message.action, out)
    : handleClientError(session, message.error, out)));
});

// Last resort for errors thrown outside a turn (e.g. malformed JSON bodies).
app.use((err, req, res, _next) => {
  logger('http', req.body?.sessionId).error(`${req.method} ${req.path} failed:`, err?.message ?? err);
  if (!res.headersSent) res.status(err?.status ?? 500).json({ error: err?.message ?? 'Server error' });
});

process.on('unhandledRejection', (err) => log.error('unhandled promise rejection:', err));

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
app.listen(PORT, HOST, () => {
  const llm = llmInfo();
  log.info(`A2UI agent server on http://${HOST}:${PORT} (Android emulator: http://10.0.2.2:${PORT})`);
  log.info(`config: mode=${DEFAULT_MODE} llm=${llm ? `${llm.provider}/${llm.model}` : 'none'} `
    + `settings=${JSON.stringify(llmSettings())} LOG_LEVEL=${process.env.LOG_LEVEL || 'info'} LOG_SSE=${process.env.LOG_SSE || 'off'}`);
  if (!llm) log.warn('no LLM provider configured: only the scripted demos will work');
});
