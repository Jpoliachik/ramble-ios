// Operator alerts, sent as Telegram messages from the operator's bot
// (TELEGRAM_BOT_TOKEN to TELEGRAM_CHAT_ID), each
// with a 6-hour cooldown per alert key, except stuck notes, which alert once
// per note. See specs/transcription.md "Operator".
// Messages never carry transcript text or credentials. Everything else is in
// Cloudflare's logs.

import { DAY, HOUR, MINUTE } from './http.js';

export const ALERT_COOLDOWN_MS = 6 * HOUR;
export const STUCK_AFTER_MS = 30 * MINUTE;
export const ERROR_WINDOW_MS = 10 * MINUTE;
export const ERROR_SPIKE = 20;

/**
 * Sends `message` unless the same alert key went out in the last 6 hours.
 * Returns true when it was sent (or would have been, with no webhook set).
 * Never throws.
 */
export async function alert(ctx, key, message) {
  try {
    const claimed = await ctx.db
      .prepare(
        `INSERT INTO alerts (key, sent_at) VALUES (?, ?)
           ON CONFLICT (key) DO UPDATE SET sent_at = excluded.sent_at WHERE alerts.sent_at <= ?
         RETURNING key`,
      )
      .bind(key, ctx.now, ctx.now - ALERT_COOLDOWN_MS)
      .first();
    if (!claimed) return false;
    await post(ctx, message);
    return true;
  } catch (err) {
    console.error(`[ops] alert ${key} failed: ${err.message}`);
    return false;
  }
}

async function post(ctx, message) {
  const token = ctx.env.TELEGRAM_BOT_TOKEN;
  const chatId = ctx.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  try {
    // Telegram Bot API sendMessage. The URL carries the token, so never log it.
    const res = await ctx.fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: `Ramble relay: ${message}` }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.error(`[ops] telegram alert failed: HTTP ${res.status}`);
  } catch (err) {
    console.error(`[ops] telegram alert failed: ${err.name}`);
  }
}

/**
 * A provider call failed because of Ramble's own setup (attempts from
 * transcribe.js): Groq's key rejected or missing, the Workers AI binding
 * missing, or Cloudflare refusing the account (free allocation used up, plan,
 * model gone). Alerted even when the backup then succeeded.
 */
export async function alertKeyProblem(ctx, attempts) {
  const meanwhile = ctx.env?.GROQ_API_KEY
    ? 'Notes fall back to Groq meanwhile.'
    : 'No Groq key is set, so notes wait and retry.';
  for (const bad of attempts ?? []) {
    if (!['key_rejected', 'key_missing', 'account'].includes(bad.outcome)) continue;
    const provider = bad.provider ?? 'groq';
    const message =
      bad.outcome === 'account'
        ? `${provider} refused Ramble's Cloudflare account (error ${bad.status ?? 'unknown'}). ${meanwhile}`
        : provider === 'workers-ai'
          ? `workers-ai isn't bound to the Worker (AI binding missing). ${meanwhile}`
          : `${provider} rejected Ramble's API key, or the key is missing.`;
    await alert(ctx, `key:${provider}`, message);
  }
}

/** A note failed for good. */
export async function alertPermanentFailure(ctx, result, error) {
  await alert(ctx, `failed:${result}`, `A note failed permanently (${result}): ${String(error ?? '').slice(0, 120)}`);
}

/** A request failed with a server error (503 from a thrown handler). Never throws. */
export async function recordServerError(ctx) {
  try {
    await ctx.db
      .prepare(`INSERT INTO error_counts (minute, n) VALUES (?, 1) ON CONFLICT (minute) DO UPDATE SET n = n + 1`)
      .bind(Math.floor(ctx.now / MINUTE))
      .run();
  } catch {
    // The database may be what is failing; the log line already went out.
  }
}

/**
 * Cron, every minute: notes still transcribing 30 minutes after they were
 * accepted, and a spike of server errors in the last 10 minutes.
 */
export async function checkAlerts(ctx) {
  const since = Math.floor((ctx.now - ERROR_WINDOW_MS) / MINUTE);
  const errors = await ctx.db.prepare(`SELECT COALESCE(SUM(n), 0) AS n FROM error_counts WHERE minute > ?`).bind(since).first();
  const failed = errors?.n ?? 0;
  if (failed >= ERROR_SPIKE) await alert(ctx, 'errors', `${failed} requests failed with a server error in the last 10 minutes. See the Worker's logs.`);
  await ctx.db.prepare(`DELETE FROM error_counts WHERE minute < ?`).bind(Math.floor((ctx.now - HOUR) / MINUTE)).run();

  await checkStuckNotes(ctx);
}

/**
 * Notes still transcribing 30 minutes after they were accepted: one alert per
 * note, the first time it is seen stuck, naming the note and its last error.
 * A note that then fails for good alerts again through alertPermanentFailure.
 */
async function checkStuckNotes(ctx) {
  const { results } = await ctx.db
    .prepare(
      `SELECT id, attempts, last_error FROM notes
        WHERE status = 'transcribing' AND accepted_at < ?
          AND NOT EXISTS (SELECT 1 FROM alerts WHERE alerts.key = 'stuck:' || notes.id)
        ORDER BY accepted_at LIMIT 20`,
    )
    .bind(ctx.now - STUCK_AFTER_MS)
    .all();
  const fresh = [];
  for (const n of results ?? []) {
    const claimed = await ctx.db
      .prepare(`INSERT INTO alerts (key, sent_at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING RETURNING key`)
      .bind(`stuck:${n.id}`, ctx.now)
      .first();
    if (claimed) fresh.push(n);
  }
  // Rows for stuck notes outlive the 20-hour retry window, then go.
  await ctx.db.prepare(`DELETE FROM alerts WHERE key LIKE 'stuck:%' AND sent_at < ?`).bind(ctx.now - 2 * DAY).run();
  if (fresh.length === 0) return;
  await post(ctx, stuckMessage(fresh));
}

export function stuckMessage(notes) {
  const describe = (n) => {
    const tries = n.attempts === 1 ? '1 attempt' : `${n.attempts} attempts`;
    const error = n.last_error ? `last error: ${String(n.last_error).slice(0, 200)}` : 'no error recorded';
    return `note ${String(n.id).slice(0, 8)} (${tries}, ${error})`;
  };
  if (notes.length === 1) {
    return `A note has waited more than 30 minutes for a transcript: ${describe(notes[0])}. It keeps retrying.`;
  }
  return `${notes.length} notes have waited more than 30 minutes for a transcript: ${notes.map(describe).join('; ')}. They keep retrying.`;
}
