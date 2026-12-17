// Transcription and formatting for uploaded notes. Behavior is
// specs/transcription.md; this file is the one place that talks to the
// provider, Cloudflare Workers AI.

import { measureDurationSeconds, splitAudio } from './audio.js';

export class TranscribeError extends Error {
  // retryable: true = Workers AI overloaded/down/slow/misconfigured; try again later.
  // Every failure is retryable today: Workers AI's errors don't tell a bad
  // file apart from a bad request of ours.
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

// The one provider and model, for everyone: Whisper v3 Turbo on Workers AI.
export const PROVIDER = 'workers-ai';
export const MODEL = '@cf/openai/whisper-large-v3-turbo';

// The call is given up after this long.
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
// Whisper's prompt holds about 224 tokens; stay well inside it so the
// person's vocabulary never breaks a note.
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

// Provider error text kept in logs and messages.
const MAX_ERROR_BODY = 200;

// --- Entry point ---

// audio: ArrayBuffer of the stored note (AAC in MP4/M4A or raw ADTS AAC).
// opts: { language, removeFillerWords, vocabulary } (others are ignored)
// env: AI (the Workers AI binding).
// deps: { timeoutMs }: for each call. The first attempt passes the inline value.
//
// Resolves { result: 'transcript' | 'no_speech', text, provider, model,
//            durationSeconds, attempts }.
//   durationSeconds: length Workers AI reported, or null if it gave none.
//   attempts: [{ provider, outcome, status }], for alerts.
// Rejects with TranscribeError (also carrying attempts).
export async function transcribeNote(audio, opts = {}, env = {}, deps = {}) {
  const timeoutMs = deps.timeoutMs ?? PROVIDER_TIMEOUT_MS;
  const options = {
    language: normalizeLanguage(opts.language),
    keywords: parseKeywords(opts.vocabulary ?? ''),
    removeFillerWords: opts.removeFillerWords === true,
  };

  const outcome = await transcribeInPieces(audio, options, env, timeoutMs, deps.pieceSeconds ?? PIECE_SECONDS);
  const attempts = [{ provider: PROVIDER, outcome: outcome.kind, status: outcome.status ?? null }];

  if (outcome.kind === 'ok') {
    const text = finishText(outcome, options);
    const silent = outcome.allSilent || isSilenceText(text);
    return {
      result: silent ? 'no_speech' : 'transcript',
      text: silent ? '' : text,
      provider: PROVIDER,
      model: MODEL,
      durationSeconds: outcome.seconds ?? null,
      attempts,
    };
  }

  const err = new TranscribeError(outcome.message, { retryable: true, provider: PROVIDER, status: outcome.status ?? null });
  err.attempts = attempts;
  throw err;
}

// --- Long notes ---

// A note longer than this goes to Workers AI in pieces of this length, all at
// once, and the transcripts are joined. One Whisper run over a long note can
// take longer than any call timeout we can give it; short pieces finish fast.
export const PIECE_SECONDS = 600;

// Same return shape as callWorkersAI. Any piece failing fails the attempt.
// pieceSeconds is PIECE_SECONDS outside tests. A note up to 5% over it (30
// seconds) still goes whole, so no piece is only a few seconds long.
async function transcribeInPieces(audio, options, env, timeoutMs, pieceSeconds) {
  const seconds = measureDurationSeconds(audio);
  const pieces = seconds != null && seconds > pieceSeconds * 1.05 ? splitAudio(audio, pieceSeconds) : null;
  if (!pieces || pieces.length < 2) return callWorkersAI(audio, options, env, timeoutMs);

  const outcomes = await Promise.all(pieces.map((p) => callWorkersAI(p.bytes, options, env, timeoutMs)));
  const failed = outcomes.find((o) => o.kind !== 'ok');
  if (failed) {
    const which = outcomes.indexOf(failed) + 1;
    return { ...failed, message: `piece ${which} of ${pieces.length}: ${failed.message}`.slice(0, MAX_ERROR_BODY) };
  }
  // Timed pieces keep their pauses; the join between pieces is a paragraph break.
  // A piece that is only Whisper's silence filler ("Thank you.") adds nothing.
  const texts = outcomes.map((o) => (o.text ?? '').trim()).filter((t) => t && !isSilenceText(t));
  return {
    kind: 'ok',
    text: texts.join('\n\n'),
    timed: outcomes.every((o) => o.timed),
    seconds: outcomes.every((o) => o.seconds != null) ? outcomes.reduce((sum, o) => sum + o.seconds, 0) : seconds,
    allSilent: outcomes.every((o) => o.allSilent || isSilenceText(o.text)),
  };
}

// --- The Workers AI call ---

// Workers AI error codes (developers.cloudflare.com/workers-ai/platform/errors/)
// that mean Ramble's Cloudflare account can't run the model: the operator is
// alerted. 3036: daily free allocation used up; 5035: needs Workers Paid;
// 3023: account blocked; 5007, 3042: no such model; 5028: model deprecated.
const WORKERS_AI_ACCOUNT_CODES = new Set([3036, 5035, 3023, 5007, 3042, 5028]);

// Returns { kind: 'ok', text, timed, seconds, allSilent } or
// { kind, status, message } for a failure, where kind is one of key_missing
// (no binding), account, rate_limited, timeout, too_large, unavailable or
// bad_response. All are retried.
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
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const CHUNK = 3 * 8192; // a multiple of 3, so chunks encode independently
  const parts = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))));
  }
  return parts.join('');
}

// --- Response parsing ---

// Whisper's shape: text, segments with timings and no-speech scores, and the
// length (transcription_info.duration, passed in).
function parseWhisper(data, duration) {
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

const RATE_PATTERN = /rate.?limit|too many requests/i;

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

function normalizeLanguage(language) {
  const code = (language ?? '').trim().toLowerCase();
  return code && code !== 'auto' ? code : null;
}

function finiteOrNull(n) {
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}
