// LLM-backed agent. The model streams JSON Lines; each complete line is validated and forwarded
// over SSE immediately, so the Compose client renders the UI progressively as it is generated.
// Invalid lines are held back and fed into a repair turn (server-side self-correction).
//
// The model itself is behind the provider interface in ./providers (Gemini, Claude, or any
// OpenAI-compatible endpoint), chosen with LLM_PROVIDER.
import {
  BASIC_CATALOG_ID, checkTree, partitionComponents, surfaceIdOf, updateComponents,
} from '../a2ui.js';
import { buildSystemPrompt } from './prompt.js';
import { selectProvider } from './providers/index.js';
import { describeProviderError } from './providers/errors.js';
import { logger, clip } from '../log.js';

const MAX_REPAIRS = 2;
const MAX_HISTORY = 16; // even, so history always starts with a user turn

// Chosen once at startup; an unknown LLM_PROVIDER fails fast here.
const provider = selectProvider(process.env);

/** Whether a configured LLM provider is available. */
export const llmAvailable = () => Boolean(provider?.isConfigured());

/** The active provider and model, e.g. `{ provider: 'claude', model: 'claude-opus-5-5' }`, or null. */
export const llmInfo = () => (llmAvailable() ? { provider: provider.name, model: provider.model } : null);

/** Non-secret provider settings for the startup log, e.g. `{ thinking: { thinkingLevel: 'minimal' } }`. */
export const llmSettings = () => provider?.settings ?? {};

/**
 * Runs one agent turn for `userText`, streaming results to `out`.
 * Up to MAX_REPAIRS extra attempts are made: after each attempt, rejected lines and incomplete component trees
 * are described back to the model, which is asked to emit only the corrections.
 * `userText` may be plain chat, or a prefixed system note: "[UI action] …", "[Client error] …".
 */
export async function runLlmTurn(session, userText, out) {
  const log = logger('llm', session.id);
  let input = userText;
  for (let attempt = 0; attempt <= MAX_REPAIRS && !out.closed; attempt++) {
    out.status(attempt === 0 ? 'Thinking…' : 'Fixing a few components…');
    const { rejected, touched, raw } = await streamOnce(session, input, out, attempt, log);
    pushHistory(session, input, raw);

    const problems = [...rejected];
    for (const sid of touched) {
      const surface = session.surfaces.get(sid);
      if (surface) problems.push(...checkTree(surface.components).map((p) => `surface "${sid}": ${p}`));
    }
    if (!problems.length) return;
    log.warn(`attempt ${attempt + 1}: ${problems.length} problem(s), asking for a repair:\n  - ${problems.map((p) => clip(p, 400)).join('\n  - ')}`);
    input = `[Server validation] These lines were rejected or left the UI incomplete:\n- ${problems.join('\n- ')}\n`
      + 'Emit ONLY the corrected A2UI lines (no "say" line). Do not re-create surfaces that already exist.';
  }
}

/**
 * One streaming model call. Text chunks are buffered and split on newlines; each complete line is handled
 * immediately (that's what makes the UI appear progressively on the device).
 * Returns { rejected: string[] errors for the repair prompt, touched: Set of surfaceIds updated, raw: model text }.
 */
async function streamOnce(session, input, out, attempt, log) {
  const system = buildSystemPrompt(session);
  const history = [...session.history, { role: 'user', text: input }];
  const tag = `${provider.name}/${provider.model} attempt ${attempt + 1}`;
  log.info(`${tag}: request (${history.length} turns, system ${system.length} chars) input: ${clip(input, 200)}`);
  if (log.debugEnabled) log.debug(`${tag}: system prompt:\n${system}`);
  const started = Date.now();
  let firstChunkAt;
  let lines = 0;
  let forwarded = 0;

  const chunks = provider.streamText({ system, history, signal: out.signal });

  let buf = '';
  let raw = '';
  const rejected = [];
  const touched = new Set();

  const handleLine = (line) => {
    line = line.trim();
    if (!line || line.startsWith('```')) return;
    lines++;
    let obj;
    try { obj = JSON.parse(line); } catch (e) {
      // Include the parser's reason and the line's end: truncated lines and stray characters show up there.
      const shown = line.length > 200 ? `${line.slice(0, 120)} … ${line.slice(-60)}` : line;
      rejected.push(`not valid JSON (${e.message}): ${shown}`);
      return;
    }
    if (typeof obj.say === 'string') { out.text(obj.say); return; }
    let res = out.a2ui(obj, { owner: 'llm' });
    // One bad component shouldn't block its valid siblings: forward those, repair the rest later.
    const comps = obj.updateComponents?.components;
    const surface = session.surfaces.get(obj.updateComponents?.surfaceId);
    if (!res.ok && Array.isArray(comps) && surface?.catalogId === BASIC_CATALOG_ID) {
      const { valid, errors } = partitionComponents(comps);
      if (valid.length && errors.length) {
        res = out.a2ui(updateComponents(obj.updateComponents.surfaceId, valid), { owner: 'llm' });
        if (res.ok) res = { ok: false, partial: true, errors };
      }
    }
    if (res.ok || res.partial) { touched.add(surfaceIdOf(obj)); forwarded++; }
    if (!res.ok) rejected.push(res.partial ? res.errors.join('; ') : `${line.slice(0, 200)} -> ${res.errors.join('; ')}`);
  };

  try {
    for await (const text of chunks) {
      if (firstChunkAt === undefined) {
        firstChunkAt = Date.now();
        log.info(`${tag}: first chunk after ${firstChunkAt - started}ms`);
      }
      raw += text;
      buf += text;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    handleLine(buf);
  } catch (err) {
    if (out.closed) { // aborted by client disconnect -> ignore
      log.info(`${tag}: client disconnected after ${Date.now() - started}ms; stopped the model stream`);
      return { rejected, touched, raw };
    }
    const { userMessage, details } = describeProviderError(err, provider);
    log.error(`${tag}: failed after ${Date.now() - started}ms:`, details);
    if (log.debugEnabled) log.debug(`${tag}: original error:`, err);
    throw new Error(userMessage, { cause: err });
  }
  log.info(`${tag}: done in ${Date.now() - started}ms: ${raw.length} chars, ${lines} lines, `
    + `${forwarded} UI messages forwarded, ${rejected.length} rejected`);
  if (!raw.trim()) log.warn(`${tag}: the model returned an empty reply`);
  if (log.debugEnabled) log.debug(`${tag}: raw model output:\n${raw}`);
  return { rejected, touched, raw };
}

/** Appends one exchange in the provider-neutral {role, text} shape (see providers/index.js ChatTurn). */
function pushHistory(session, userText, modelText) {
  session.history.push(
    { role: 'user', text: userText },
    { role: 'assistant', text: modelText || '{}' },
  );
  if (session.history.length > MAX_HISTORY) session.history.splice(0, session.history.length - MAX_HISTORY);
}
