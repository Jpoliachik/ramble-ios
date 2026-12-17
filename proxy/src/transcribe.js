// Transcription and formatting for uploaded notes. Behavior is
// specs/transcription.md; this file is the one place that talks to the
// providers: Cloudflare Workers AI first, Groq as the backup.

export class TranscribeError extends Error {
  // retryable: true = providers overloaded/down/slow/misconfigured; try again later
  // retryable: false = the audio itself was rejected (result "audio_rejected")
  constructor(message, { retryable, provider = null, status = null } = {}) {
    super(message);
    this.name = 'TranscribeError';
    this.retryable = retryable;
    this.provider = provider;
    this.status = status;
    // Filled in by transcribeNote for the caller's alerts.
    this.attempts = [];
  }
}

// --- Configuration ---

// One model for everyone, Whisper v3 Turbo. Workers AI runs it inside
// Cloudflare with no per-request audio limit tied to a plan; Groq's free plan
// refuses long notes, so it is only the backup when Workers AI fails.
export const PROVIDER = 'workers-ai';
export const MODEL = '@cf/openai/whisper-large-v3-turbo';
export const BACKUP_PROVIDER = 'groq';
export const BACKUP_MODEL = 'whisper-large-v3-turbo';

// Each provider call is given up after this long.
export const PROVIDER_TIMEOUT_MS = 180_000;

// The first attempt runs as the upload is accepted, inside the Worker's
// waitUntil budget (about 30 seconds after the response), so its call gets
// at most 20 seconds. Later attempts, from the cron, keep the long timeout.
export const INLINE_PROVIDER_TIMEOUT_MS = 20_000;

// Filler words removed when "Remove filler words" is on. Keeps "like" and
// "you know", which often carry meaning.
const FILLER_REGEX = /\b(?:um+|uh+|er+|ah+|hmm+|mhm+|uhm+|erm+)\b[\s,.;:!?]*/gi;

// Vocabulary limits. `<`, `>` and line breaks inside a term are dropped.
const MAX_KEYWORDS = 100;
const MAX_KEYWORD_LENGTH = 100;
// Whisper's prompt holds about 224 tokens; stay well inside it so Groq never
// rejects a note because of the person's vocabulary.
const MAX_WHISPER_PROMPT_TERMS_LENGTH = 600;

// Paragraphs when the provider gives no timing.
const PARAGRAPH_PAUSE_SECONDS = 2.0;
const PARAGRAPH_MIN_LENGTH = 500;
const PARAGRAPH_TARGET_LENGTH = 350;
const PARAGRAPH_ORPHAN_LENGTH = 80;

// What Whisper says over silence. A transcript that is only one of these,
// ignoring case and surrounding punctuation, is "No speech detected".
const SILENCE_PHRASES = new Set([
  'thank you',
  'thanks for watching',
  'thank you for watching',
  'you',
  'bye',
]);

// Whisper's own thresholds for "this segment is silence".
const NO_SPEECH_PROB_THRESHOLD = 0.6;
const LOGPROB_THRESHOLD = -1.0;

// Provider error bodies kept in logs and messages.
const MAX_ERROR_BODY = 200;

// --- Entry point ---

// audio: ArrayBuffer of the stored note (AAC in MP4/M4A or raw ADTS AAC).
// opts: { contentType, language, removeFillerWords, vocabulary }
// env: AI (Workers AI binding), GROQ_API_KEY (backup; optional).
// deps: { fetch, timeoutMs }: timeoutMs for each provider call. The first
// attempt passes the inline value.
//
// Workers AI is tried first. If it fails, Groq is tried in the same attempt
// when its key is set, except after a Workers AI timeout on the short first
// attempt. The note fails for good only when the
// last provider tried rejected the audio itself.
//
// Resolves { result: 'transcript' | 'no_speech', text, provider, model,
//            durationSeconds, attempts }.
//   durationSeconds: length the provider reported, or null if it gave none.
//   attempts: [{ provider, outcome, status }], for alerts.
// Rejects with TranscribeError (also carrying attempts).
export async function transcribeNote(audio, opts = {}, env = {}, deps = {}) {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? PROVIDER_TIMEOUT_MS;

  const options = {
    contentType: normalizeContentType(opts.contentType),
    language: normalizeLanguage(opts.language),
    keywords: parseKeywords(opts.vocabulary ?? ''),
    removeFillerWords: opts.removeFillerWords === true,
  };

  const attempts = [];
  let outcome = await callWorkersAI(audio, options, env, timeoutMs);
  let provider = PROVIDER;
  let model = MODEL;
  attempts.push({ provider, outcome: outcome.kind, status: outcome.status ?? null });

  // A Workers AI timeout on the short first attempt only means the note is
  // long or Workers AI is slow: the cron retries it with the long timeout
  // instead of also sending the audio to Groq (the call can't be cancelled).
  const inlineTimeout = outcome.kind === 'timeout' && timeoutMs < PROVIDER_TIMEOUT_MS;
  if (!isResult(outcome) && env.GROQ_API_KEY && !inlineTimeout) {
    const first = outcome;
    outcome = await callGroq(audio, options, env, fetchFn, timeoutMs);
    provider = BACKUP_PROVIDER;
    model = BACKUP_MODEL;
    attempts.push({ provider, outcome: outcome.kind, status: outcome.status ?? null });
    if (!isResult(outcome)) {
      outcome = { ...outcome, message: `${PROVIDER}: ${String(first.message).slice(0, 80)}; ${outcome.message}` };
    }
  }

  if (isResult(outcome)) {
    const text = outcome.kind === 'ok' ? finishText(outcome, options) : '';
    const silent = outcome.kind === 'too_short' || outcome.allSilent || isSilenceText(text);
    return {
      result: silent ? 'no_speech' : 'transcript',
      text: silent ? '' : text,
      provider,
      model,
      durationSeconds: outcome.seconds ?? null,
      attempts,
    };
  }

  // audio_rejected stops for good; anything about load, keys, money or size
  // waits and is retried.
  const err = new TranscribeError(outcome.message, {
    retryable: outcome.kind !== 'audio_rejected',
    provider,
    status: outcome.status ?? null,
  });
  err.attempts = attempts;
  throw err;
}

const isResult = (outcome) => outcome.kind === 'ok' || outcome.kind === 'too_short';

// --- The Workers AI call ---

// Workers AI error codes (developers.cloudflare.com/workers-ai/platform/errors/)
// that mean Ramble's Cloudflare account can't run the model: the operator is
// alerted. 3036: daily free allocation used up; 5035: needs Workers Paid;
// 3023: account blocked; 5007, 3042: no such model; 5028: model deprecated.
const WORKERS_AI_ACCOUNT_CODES = new Set([3036, 5035, 3023, 5007, 3042, 5028]);

// Same return shapes as callGroq. Nothing from Workers AI fails a note for
// good: its errors don't tell a bad file apart from a bad request of ours.
async function callWorkersAI(audio, options, env, timeoutMs) {
  if (!env.AI) {
    console.error('[transcribe] workers-ai binding missing');
    return { kind: 'key_missing', status: null, message: 'AI binding not configured' };
  }
  const input = { audio: toBase64(audio), task: 'transcribe' };
  if (options.language) input.language = options.language;
  const terms = whisperPromptTerms(options.keywords);
  if (terms) input.initial_prompt = buildWhisperPrompt(terms);

  let data;
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), timeoutMs);
    });
    data = await Promise.race([env.AI.run(MODEL, input), timeout]);
  } catch (err) {
    const message = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, MAX_ERROR_BODY);
    const kind = classifyWorkersAIError(err);
    console.error(`[transcribe] workers-ai error (${kind}): ${message}`);
    return { kind, status: workersAICode(message), message };
  } finally {
    clearTimeout(timer);
  }

  const parsed = data ? parseWhisper(data, data.transcription_info?.duration) : null;
  if (!parsed) {
    console.error('[transcribe] workers-ai returned an unreadable response');
    return { kind: 'bad_response', status: null, message: 'workers-ai returned no transcript' };
  }
  return { kind: 'ok', ...parsed };
}

function workersAICode(message) {
  const m = /\b([235]\d{3})\b/.exec(message ?? '');
  return m ? Number(m[1]) : null;
}

/** What a Workers AI failure means. Every kind is retryable. */
export function classifyWorkersAIError(err) {
  if (err?.name === 'TimeoutError') return 'timeout';
  const message = String(err?.message ?? err ?? '');
  const code = workersAICode(message);
  if (WORKERS_AI_ACCOUNT_CODES.has(code)) return 'account';
  if (code === 3040 || RATE_PATTERN.test(message) || /capacity/i.test(message)) return 'rate_limited';
  if (code === 3007 || code === 3008) return 'timeout';
  if (code === 3006 || /too large/i.test(message)) return 'too_large';
  return 'unavailable';
}

/** Base64 without building one huge binary string (notes run up to 20 MB). */
export function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const CHUNK = 3 * 8192; // a multiple of 3, so chunks encode independently
  const parts = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))));
  }
  return parts.join('');
}

// --- The Groq call ---

// Returns one of:
//   { kind: 'ok', text, timed, seconds, allSilent }
//   { kind: 'too_short', status }                   audio too short: no speech
//   { kind: 'audio_rejected', status, message }     stop: Groq can't take it
//   { kind: <retryable outcome>, status, message }  try again later
// Retryable outcomes: key_missing, key_rejected, rate_limited, unavailable,
// timeout, billing, too_large, bad_response.
async function callGroq(audio, options, env, fetchFn, timeoutMs) {
  const key = env.GROQ_API_KEY;
  if (!key) {
    console.error('[transcribe] groq key missing');
    return { kind: 'key_missing', status: null, message: 'groq key not configured' };
  }

  const blob = new Blob([audio], { type: options.contentType });
  const fileName = options.contentType === 'audio/aac' ? 'recording.aac' : 'recording.m4a';
  let res;
  try {
    res = await fetchFn('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: buildGroqForm(blob, fileName, options),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    console.error(`[transcribe] groq ${timedOut ? 'timed out' : 'unreachable'}`);
    return { kind: timedOut ? 'timeout' : 'unavailable', status: null, message: 'groq unreachable' };
  }

  if (!res.ok) {
    const raw = await safeText(res);
    const body = truncateBody(raw);
    const kind = classifyHttpFailure(res.status, body);
    console.error(`[transcribe] groq error ${res.status} (${kind}): ${body}`);
    return { kind, status: res.status, message: `groq answered ${res.status}: ${groqErrorSummary(raw)}` };
  }

  let data;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  const parsed = data ? parseWhisper(data) : null;
  if (!parsed) {
    console.error('[transcribe] groq returned an unreadable response');
    return { kind: 'bad_response', status: res.status, message: 'groq returned no transcript' };
  }
  return { kind: 'ok', ...parsed };
}

/** Multipart body for Groq's Whisper endpoint. */
export function buildGroqForm(file, fileName, options) {
  const form = new FormData();
  form.append('file', file, fileName);
  form.append('model', BACKUP_MODEL);
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0');
  if (options.language) form.append('language', options.language);
  const terms = whisperPromptTerms(options.keywords);
  if (terms) form.append('prompt', buildWhisperPrompt(terms));
  return form;
}

// --- Response parsing ---

// Both providers answer in Whisper's shape: text, segments with timings and
// no-speech scores, and the length (Groq: duration; Workers AI:
// transcription_info.duration, passed in).
function parseWhisper(data, duration = data.duration) {
  if (typeof data.text !== 'string') return null;
  const segments = Array.isArray(data.segments) ? data.segments : [];
  return {
    text: segments.length > 0 ? formatSegmentsIntoParagraphs(segments) : data.text,
    timed: segments.length > 0,
    seconds: finiteOrNull(duration),
    allSilent: segments.length > 0 && segments.every(isSilentSegment),
  };
}

// Prompt echo, filler words and paragraphs, in that order.
function finishText(outcome, options) {
  let text = (outcome.text ?? '').trim();
  // Whisper gets the vocabulary as a prompt, and sometimes echoes it.
  const terms = whisperPromptTerms(options.keywords);
  if (terms) text = stripPromptEcho(text, terms);
  if (options.removeFillerWords) text = stripFillerWords(text);
  if (!outcome.timed) text = formatTextIntoParagraphs(text);
  return (text ?? '').trim();
}

// --- Error classification ---

const BILLING_PATTERN = /billing|quota|spend|credit|payment|insufficient|balance|organization_restricted/i;
const RATE_PATTERN = /rate.?limit|too many requests/i;
const TOO_SHORT_PATTERN = /too short/i;

// What a non-2xx answer means. Only a 4xx about the audio itself fails the
// note; anything that is about load, keys, money or size is retried.
export function classifyHttpFailure(status, body = '') {
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  if (status === 401 || status === 403) return 'key_rejected';
  if (status === 402) return 'billing';
  if (status === 413) return 'too_large';
  if (status >= 400) {
    if (BILLING_PATTERN.test(body)) return 'billing';
    if (RATE_PATTERN.test(body)) return 'rate_limited';
    if (TOO_SHORT_PATTERN.test(body)) return 'too_short';
    return 'audio_rejected';
  }
  return 'unavailable'; // 1xx/3xx: not an answer we can use
}

function truncateBody(body) {
  return (body ?? '').slice(0, MAX_ERROR_BODY);
}

/**
 * Groq's error message without the JSON wrapping or the organization ID, so
 * the part that matters (which limit, how much was asked) fits in last_error
 * and the operator's alert. Falls back to the raw body.
 */
export function groqErrorSummary(body) {
  let text = body ?? '';
  try {
    const message = JSON.parse(text)?.error?.message;
    if (typeof message === 'string' && message) text = message;
  } catch {
    // Not JSON: keep the raw body.
  }
  return truncateBody(text.replace(/\s*in organization `[^`]*`/g, '').replace(/\s+/g, ' ').trim());
}

async function safeText(res) {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

// --- Silence ---

// A transcript that is empty or only a known Whisper silence phrase.
export function isSilenceText(text) {
  const core = (text ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '');
  return core === '' || SILENCE_PHRASES.has(core);
}

// Whisper's own rule: likely no speech and low confidence in the words.
function isSilentSegment(segment) {
  return (
    typeof segment.no_speech_prob === 'number' &&
    typeof segment.avg_logprob === 'number' &&
    segment.no_speech_prob > NO_SPEECH_PROB_THRESHOLD &&
    segment.avg_logprob < LOGPROB_THRESHOLD
  );
}

// --- Formatting helpers ---

/** Paragraph break wherever two timed pieces are 2 seconds or more apart. */
export function formatSegmentsIntoParagraphs(segments, pauseThreshold = PARAGRAPH_PAUSE_SECONDS) {
  if (!segments || segments.length === 0) return '';

  const paragraphs = [];
  let current = [];
  for (let i = 0; i < segments.length; i++) {
    if (i > 0 && segments[i].start - segments[i - 1].end >= pauseThreshold && current.length > 0) {
      paragraphs.push(current.join(' '));
      current = [];
    }
    const text = (segments[i].text ?? '').trim();
    if (text) current.push(text);
  }
  if (current.length > 0) paragraphs.push(current.join(' '));
  return paragraphs.join('\n\n');
}

/**
 * Paragraphs for text without timings: from 500 characters up, break at the
 * first sentence end once a paragraph reaches 350, and fold a last piece
 * under 80 characters into the paragraph before it.
 */
export function formatTextIntoParagraphs(text) {
  if (!text) return text;

  const trimmed = text.trim();
  if (trimmed.length < PARAGRAPH_MIN_LENGTH) return trimmed;
  if (/\n\s*\n/.test(trimmed)) return trimmed;

  const sentences = trimmed.match(/[^.!?…。！？]+(?:[.!?…。！？]+["'”’)\]]*|$)/g);
  if (!sentences || sentences.length < 2) return trimmed;

  const paragraphs = [];
  let current = '';
  for (const sentence of sentences) {
    const clean = sentence.trim();
    if (!clean) continue;
    current = current ? `${current} ${clean}` : clean;
    if (current.length >= PARAGRAPH_TARGET_LENGTH) {
      paragraphs.push(current);
      current = '';
    }
  }
  if (current) {
    if (paragraphs.length > 0 && current.length < PARAGRAPH_ORPHAN_LENGTH) {
      paragraphs[paragraphs.length - 1] += ` ${current}`;
    } else {
      paragraphs.push(current);
    }
  }
  return paragraphs.join('\n\n');
}

/**
 * The vocabulary as terms: split on commas and line breaks, `<` and `>`
 * dropped, case-only duplicates ignored, at most 100 terms of 100 characters.
 */
export function parseKeywords(vocabulary) {
  if (!vocabulary || typeof vocabulary !== 'string') return [];

  const seen = new Set();
  const keywords = [];
  for (const raw of vocabulary.split(/[,\n\r]+/)) {
    const term = raw
      .replace(/[<>]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_KEYWORD_LENGTH)
      .trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    keywords.push(term);
    if (keywords.length >= MAX_KEYWORDS) break;
  }
  return keywords;
}

// Terms joined for the Whisper prompt, cut at a term boundary to fit.
function whisperPromptTerms(keywords) {
  let joined = '';
  for (const term of keywords) {
    const next = joined ? `${joined}, ${term}` : term;
    if (next.length > MAX_WHISPER_PROMPT_TERMS_LENGTH) break;
    joined = next;
  }
  return joined;
}

// A complete sentence: Whisper continues a bare list into the transcript
// more often than it repeats finished prose.
export function buildWhisperPrompt(vocabulary) {
  return `Names and terms that may come up: ${vocabulary}.`;
}

// If Whisper still echoes the prompt at the end, cut it. Needs a word
// boundary before the match so real speech isn't eaten.
export function stripPromptEcho(text, vocabulary) {
  if (!text || !vocabulary) return text;
  const trimTrailing = (s) => s.replace(/[\s.,;:!?]+$/, '');
  const candidates = [buildWhisperPrompt(vocabulary), vocabulary]
    .map(trimTrailing)
    .filter(Boolean)
    .map((c) => c.toLowerCase())
    .sort((a, b) => b.length - a.length);

  const haystack = trimTrailing(text);
  const lower = haystack.toLowerCase();
  for (const candidate of candidates) {
    if (!lower.endsWith(candidate)) continue;
    const cut = haystack.length - candidate.length;
    if (cut !== 0 && !/[\s.,;:!?]/.test(haystack[cut - 1])) continue;
    return haystack.slice(0, cut).replace(/[\s,;:]+$/, '');
  }
  return text;
}

/** Remove "um", "uh" and friends, keeping paragraph breaks. */
export function stripFillerWords(text) {
  if (!text) return text;
  return text
    .replace(FILLER_REGEX, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').replace(/\s+([,.!?;:])/g, '$1').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// --- Small utilities ---

function normalizeContentType(type) {
  const base = (type ?? '').split(';')[0].trim().toLowerCase();
  return base || 'audio/mp4';
}

function normalizeLanguage(language) {
  const code = (language ?? '').trim().toLowerCase();
  return code && code !== 'auto' ? code : null;
}

function finiteOrNull(n) {
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}
