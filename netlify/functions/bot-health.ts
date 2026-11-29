/**
 * Deploy probe for the autonomous bot (Milestone 2). Public, read-only, no secrets.
 * After Publish, open https://pipnosis.com/.netlify/functions/bot-health — if it answers with this
 * build id, hand-written Netlify functions reach production via Bolt Publish.
 *
 * Audit rules (Haggai, 29 Nov 2026): the response shows ONLY true/false per env var NAME.
 * Never values, lengths, prefixes, hashes, request data, user/auth info or error details.
 * No database or network calls. GET/HEAD only.
 */
import type { Handler } from '@netlify/functions';

export const BOT_BUILD_ID = 'bot-m2-probe-2026-11-29';

/** Env var names the bot's server functions will need. Presence only. */
const CHECKED_ENV = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'OPENAI_API_KEY', 'METAAPI_TOKEN', 'METAAPI_ACCOUNT_ID'] as const;

const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };

export const handler: Handler = async (event) => {
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'HEAD') {
    return { statusCode: 405, headers: HEADERS, body: JSON.stringify({ ok: false }) };
  }
  const env: Record<string, boolean> = {};
  for (const k of CHECKED_ENV) {
    const v = process.env[k];
    env[k] = typeof v === 'string' && v.trim() !== '';
  }
  return {
    statusCode: 200,
    headers: HEADERS,
    body: JSON.stringify({ ok: true, build: BOT_BUILD_ID, env }),
  };
};
