// Workers AI call, error classification, options and formatting for
// src/transcribe.js. A fake AI binding only: no network, no credentials.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  TranscribeError,
  transcribeNote,
  classifyWorkersAIError,
  toBase64,
  isSilenceText,
  parseKeywords,
  stripPromptEcho,
  stripFillerWords,
  formatSegmentsIntoParagraphs,
  formatTextIntoParagraphs,
} from '../src/transcribe.js';

const AUDIO = new Uint8Array([0, 1, 2, 3]).buffer;

// answer: (model, input) => Whisper output, or throws. Records each call.
function setup(answer) {
  const calls = [];
  const env = {
    AI: {
      run: async (model, input) => {
        calls.push({ model, input });
        return answer(model, input);
      },
    },
  };
  return { env, calls };
}

const whisper = (text, extra = {}) => ({
  text,
  transcription_info: { language: 'en', duration: 42.5 },
  segments: [{ start: 0, end: 3, text, no_speech_prob: 0.01, avg_logprob: -0.2 }],
  ...extra,
});
const ok = (text, extra) => () => whisper(text, extra);
const fails = (message) => () => {
  throw new Error(message);
};

const opts = (extra = {}) => ({
  contentType: 'audio/mp4',
  language: null,
  removeFillerWords: false,
  vocabulary: '',
  ...extra,
});

describe('transcribeNote', () => {
  it('uses Workers AI Whisper v3 Turbo with the audio as base64', async () => {
    const { env, calls } = setup(ok('Hello there.'));
    const audio = new Uint8Array([104, 105, 33, 0, 255]).buffer;
    const out = await transcribeNote(audio, opts(), env, {});
    assert.equal(out.result, 'transcript');
    assert.equal(out.text, 'Hello there.');
    assert.equal(out.provider, 'workers-ai');
    assert.equal(out.model, '@cf/openai/whisper-large-v3-turbo');
    assert.equal(out.durationSeconds, 42.5);
    assert.deepEqual(out.attempts, [{ provider: 'workers-ai', outcome: 'ok', status: null }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, '@cf/openai/whisper-large-v3-turbo');
    assert.equal(calls[0].input.audio, Buffer.from(audio).toString('base64'));
    assert.equal(calls[0].input.task, 'transcribe');
  });

  it('gives up on a slow call after the timeout', async () => {
    const env = { AI: { run: () => new Promise(() => {}) } };
    await assert.rejects(transcribeNote(AUDIO, opts(), env, { timeoutMs: 20 }), (err) => {
      assert.equal(err.retryable, true);
      assert.deepEqual(err.attempts, [{ provider: 'workers-ai', outcome: 'timeout', status: null }]);
      return true;
    });
  });
});

describe('transcribeNote: failures', () => {
  it('every Workers AI error is retryable, with its code as status', async () => {
    for (const [message, outcome, status] of [
      ['AiError: 3040: Out of capacity', 'rate_limited', 3040],
      ['AiError: 3036: Account limited', 'account', 3036],
      ['AiError: 3006: Request is too large', 'too_large', 3006],
      ['AiError: 5004: Invalid data', 'unavailable', 5004],
      ['InferenceUpstreamError: boom', 'unavailable', null],
    ]) {
      const { env } = setup(fails(message));
      await assert.rejects(transcribeNote(AUDIO, opts(), env, {}), (err) => {
        assert.ok(err instanceof TranscribeError);
        assert.equal(err.retryable, true);
        assert.equal(err.provider, 'workers-ai');
        assert.deepEqual(err.attempts, [{ provider: 'workers-ai', outcome, status }]);
        return true;
      });
    }
  });

  it('an unreadable answer is retryable', async () => {
    const { env } = setup(() => ({ nope: true }));
    await assert.rejects(transcribeNote(AUDIO, opts(), env, {}), (err) => {
      assert.equal(err.attempts[0].outcome, 'bad_response');
      return true;
    });
  });

  it('a missing binding is reported as key_missing', async () => {
    await assert.rejects(transcribeNote(AUDIO, opts(), {}, {}), (err) => {
      assert.deepEqual(err.attempts, [{ provider: 'workers-ai', outcome: 'key_missing', status: null }]);
      return true;
    });
  });

  it('keeps at most 200 characters of a provider error', async () => {
    const { env } = setup(fails('x'.repeat(5000)));
    const originalError = console.error;
    const logged = [];
    console.error = (msg) => logged.push(msg);
    try {
      await assert.rejects(transcribeNote(AUDIO, opts(), env, {}), (err) => {
        assert.ok(err.message.length <= 200);
        return true;
      });
    } finally {
      console.error = originalError;
    }
    assert.ok(logged.every((line) => !line.includes('x'.repeat(201))));
  });
});

describe('silent notes', () => {
  it('"Thank you." alone is no speech', async () => {
    const { env } = setup(ok('Thank you.'));
    const out = await transcribeNote(AUDIO, opts(), env, {});
    assert.equal(out.result, 'no_speech');
    assert.equal(out.text, '');
  });

  it('a real thanks inside a longer note survives', async () => {
    const text = 'Thank you. Remind me to call Sam tomorrow.';
    const { env } = setup(ok(text));
    const out = await transcribeNote(AUDIO, opts(), env, {});
    assert.equal(out.result, 'transcript');
    assert.equal(out.text, text);
  });

  it("every segment silent by Whisper's own measure is no speech", async () => {
    const { env } = setup(
      ok('Okay.', { segments: [{ start: 0, end: 20, text: 'Okay.', no_speech_prob: 0.95, avg_logprob: -1.4 }] }),
    );
    const out = await transcribeNote(AUDIO, opts(), env, {});
    assert.equal(out.result, 'no_speech');
  });

  it('empty text is no speech', async () => {
    const { env } = setup(() => ({ text: '', segments: [] }));
    assert.equal((await transcribeNote(AUDIO, opts(), env, {})).result, 'no_speech');
  });

  it('a prompt echo over silence is no speech', async () => {
    const { env } = setup(ok('Names and terms that may come up: Goodloop, Ramble.'));
    const out = await transcribeNote(AUDIO, opts({ vocabulary: 'Goodloop, Ramble' }), env, {});
    assert.equal(out.result, 'no_speech');
  });

  it('isSilenceText matches the listed phrases only', () => {
    for (const t of ['Thank you.', 'thanks for watching!', ' Thank you for watching. ', 'you', 'Bye.', '', '...']) {
      assert.equal(isSilenceText(t), true, t);
    }
    for (const t of ['Thank you. Remind me to call Sam.', 'Bye bye.', 'Thanks!']) {
      assert.equal(isSilenceText(t), false, t);
    }
  });
});

describe('options', () => {
  it('passes the language hint, and none for auto-detect', async () => {
    let s = setup(ok('Hola.'));
    await transcribeNote(AUDIO, opts({ language: 'es' }), s.env, {});
    assert.equal(s.calls[0].input.language, 'es');
    s = setup(ok('Hola.'));
    await transcribeNote(AUDIO, opts({ language: 'auto' }), s.env, {});
    assert.equal('language' in s.calls[0].input, false);
  });

  it('vocabulary goes to Whisper as a prompt, and none when empty', async () => {
    let s = setup(ok('Hi there.'));
    await transcribeNote(AUDIO, opts({ vocabulary: 'Ramble, Goodloop' }), s.env, {});
    assert.equal(s.calls[0].input.initial_prompt, 'Names and terms that may come up: Ramble, Goodloop.');
    s = setup(ok('Hi there.'));
    await transcribeNote(AUDIO, opts(), s.env, {});
    assert.equal('initial_prompt' in s.calls[0].input, false);
  });

  it('removes filler words when on, keeps them when off', async () => {
    const said = 'Um, so I think, uh, we should ship it';
    let s = setup(ok(said));
    assert.equal((await transcribeNote(AUDIO, opts({ removeFillerWords: true }), s.env, {})).text, 'so I think, we should ship it');
    s = setup(ok(said));
    assert.equal((await transcribeNote(AUDIO, opts(), s.env, {})).text, said);
  });

  it('breaks paragraphs on 2-second pauses between segments', async () => {
    const { env } = setup(
      ok('First part. Second part.', {
        segments: [
          { start: 0, end: 2, text: ' First part.', no_speech_prob: 0, avg_logprob: -0.1 },
          { start: 5, end: 7, text: ' Second part.', no_speech_prob: 0, avg_logprob: -0.1 },
        ],
      }),
    );
    const out = await transcribeNote(AUDIO, opts(), env, {});
    assert.equal(out.text, 'First part.\n\nSecond part.');
  });

  it('groups sentences when no timings come back', async () => {
    const sentence = 'This is a sentence that is about fifty characters. ';
    const text = sentence.repeat(12).trim();
    const { env } = setup(() => ({ text }));
    const out = await transcribeNote(AUDIO, opts(), env, {});
    assert.ok(out.text.includes('\n\n'));
    assert.equal(out.durationSeconds, null);
  });
});

describe('helpers', () => {
  it('classifyWorkersAIError', () => {
    const e = (m) => new Error(m);
    assert.equal(classifyWorkersAIError(e('AiError: 3036: Account limited')), 'account');
    assert.equal(classifyWorkersAIError(e('5035: requires Workers Paid')), 'account');
    assert.equal(classifyWorkersAIError(e('AiError: 3040: Out of capacity')), 'rate_limited');
    assert.equal(classifyWorkersAIError(e('3007: Timeout')), 'timeout');
    assert.equal(classifyWorkersAIError(e('3006: Request is too large')), 'too_large');
    assert.equal(classifyWorkersAIError(e('InferenceUpstreamError: something')), 'unavailable');
  });

  it('toBase64 matches Node for every length around the chunk size', () => {
    for (const n of [0, 1, 2, 3, 24575, 24576, 24577, 100_000]) {
      const bytes = new Uint8Array(n).map((_, i) => (i * 31) & 255);
      assert.equal(toBase64(bytes.buffer), Buffer.from(bytes).toString('base64'));
    }
  });

  it('parseKeywords splits, cleans and dedupes', () => {
    assert.deepEqual(parseKeywords('Ramble, ramble\nGood<loop>\r\n  Sam  '), ['Ramble', 'Goodloop', 'Sam']);
    assert.equal(parseKeywords(Array.from({ length: 150 }, (_, i) => `t${i}`).join(',')).length, 100);
    assert.equal(parseKeywords('a'.repeat(150))[0].length, 100);
    assert.deepEqual(parseKeywords(''), []);
  });

  it('stripPromptEcho removes a trailing echo only at a word boundary', () => {
    assert.equal(stripPromptEcho('Buy milk. Goodloop, Ramble', 'Goodloop, Ramble'), 'Buy milk.');
    assert.equal(stripPromptEcho('Hello xGoodloop, Ramble', 'Goodloop, Ramble'), 'Hello xGoodloop, Ramble');
  });

  it('stripFillerWords handles drawn-out forms and keeps paragraphs and "like"', () => {
    assert.equal(stripFillerWords('Ummm I like it.\n\nHmm, you know, yes.'), 'I like it.\n\nyou know, yes.');
  });

  it('formatSegmentsIntoParagraphs and formatTextIntoParagraphs', () => {
    assert.equal(formatSegmentsIntoParagraphs([]), '');
    assert.equal(formatTextIntoParagraphs('Short. Text.'), 'Short. Text.');
    const long = 'A sentence of roughly forty characters here. '.repeat(15).trim();
    const paragraphs = formatTextIntoParagraphs(long).split('\n\n');
    assert.ok(paragraphs.length >= 2);
    assert.ok(paragraphs.every((p) => p.length >= 80));
  });
});

describe('long notes', () => {
  const m4a = new Uint8Array(readFileSync(new URL('./fixtures/sine-25s.m4a', import.meta.url))).buffer;

  it('sends a long note in pieces at once and joins the transcripts in order', async () => {
    let n = 0;
    const { env, calls } = setup(() => {
      n += 1;
      return whisper(`Part ${n}.`, { transcription_info: { duration: 5 } });
    });
    const out = await transcribeNote(m4a, opts(), env, { pieceSeconds: 5 });
    assert.equal(calls.length, 5);
    assert.ok(calls.every((c) => Buffer.from(c.input.audio, 'base64')[0] === 0xff)); // ADTS pieces
    assert.equal(out.text, 'Part 1.\n\nPart 2.\n\nPart 3.\n\nPart 4.\n\nPart 5.');
    assert.equal(out.durationSeconds, 25);
  });

  it('one failed piece fails the attempt, saying which', async () => {
    let n = 0;
    const { env } = setup(() => {
      n += 1;
      if (n === 2) throw new Error('AiError: 3040: Out of capacity');
      return whisper('ok');
    });
    await assert.rejects(transcribeNote(m4a, opts(), env, { pieceSeconds: 5 }), (err) => {
      assert.equal(err.retryable, true);
      assert.ok(err.message.startsWith('piece 2 of 5: AiError: 3040'));
      return true;
    });
  });

  it('a note at most 5% over the piece length goes whole', async () => {
    const { env, calls } = setup(ok('Whole.'));
    await transcribeNote(m4a, opts(), env, { pieceSeconds: 24 });
    assert.equal(calls.length, 1);
  });
});
