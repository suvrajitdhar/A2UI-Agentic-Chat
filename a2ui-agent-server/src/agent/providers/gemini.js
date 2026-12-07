// Google Gemini via the official @google/genai SDK.
//   GEMINI_API_KEY         required
//   GEMINI_MODEL           default gemini-2.5-flash
//   GEMINI_THINKING_LEVEL  Gemini 3.x+ only: minimal (default) | low | medium | high | default
//                          ("default" sends no thinking setting and lets the model decide).
//                          Gemini 2.x models always get thinkingBudget: 0 (thinking off), because they
//                          don't accept thinkingLevel, and Gemini 3.x+ rejects thinkingBudget: 0 with
//                          400 INVALID_ARGUMENT.
import { GoogleGenAI } from '@google/genai';

const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high'];

/**
 * Picks the thinking setting the model accepts; lower = faster first component.
 * Exported for tests.
 *
 * @param {string} model e.g. "gemini-2.5-flash", "gemini-3.5-flash-lite"
 * @param {string | undefined} level GEMINI_THINKING_LEVEL
 * @returns {object | undefined} the `thinkingConfig` to send, or undefined to send none
 */
export function geminiThinkingConfig(model, level) {
  if (/^gemini-2(\.|-)/.test(model)) return { thinkingBudget: 0 };
  const wanted = (level || 'minimal').trim().toLowerCase();
  if (wanted === 'default') return undefined;
  if (!THINKING_LEVELS.includes(wanted)) {
    throw new Error(`Invalid GEMINI_THINKING_LEVEL "${level}". Use one of: ${[...THINKING_LEVELS, 'default'].join(', ')}.`);
  }
  return { thinkingLevel: wanted };
}

/**
 * @param {Record<string, string | undefined>} env
 * @returns {import('./index.js').LlmProvider}
 */
export function createGeminiProvider(env) {
  const model = env.GEMINI_MODEL || 'gemini-2.5-flash';
  const thinkingConfig = geminiThinkingConfig(model, env.GEMINI_THINKING_LEVEL);
  let client;

  return {
    name: 'gemini',
    model,
    /** Non-secret settings, printed in the startup log. */
    settings: { thinking: thinkingConfig ?? 'model default' },
    isConfigured: () => Boolean(env.GEMINI_API_KEY),

    async *streamText({ system, history, signal }) {
      client ??= new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
      const stream = await client.models.generateContentStream({
        model,
        // Gemini calls the assistant role "model".
        contents: history.map((turn) => ({
          role: turn.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: turn.text }],
        })),
        config: {
          systemInstruction: system,
          temperature: 0.4,
          ...(thinkingConfig && { thinkingConfig }),
          abortSignal: signal,
        },
      });
      for await (const chunk of stream) {
        if (chunk.text) yield chunk.text;
      }
    },
  };
}
