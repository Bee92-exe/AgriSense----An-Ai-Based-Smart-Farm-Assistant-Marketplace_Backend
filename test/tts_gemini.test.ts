import { afterEach, describe, expect, it, vi } from 'vitest';

import { chunkText } from '../src/services/ttsService';

/**
 * The speech endpoint has one contract the app depends on: a 200 carrying
 * `audio_base64` + `mime_type`, or a 503 `tts_unavailable` that makes the app
 * fall back to the device voice. Everything below is about that contract
 * surviving the Gemini key, model and quota failures that actually happen.
 */

/** A minimal 24 kHz mono 16-bit WAV holding `samples` zero-value samples. */
function wav(samples: number): Buffer {
  const data = Buffer.alloc(samples * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function audioResponse(samples = 24): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/wav',
                  data: wav(samples).toString('base64'),
                },
              },
            ],
          },
        },
      ],
    }),
    { status: 200 },
  );
}

function voicesResponse(): Response {
  return new Response(
    JSON.stringify({ voices: [{ id: 'Kore', gender: 'female' }] }),
    { status: 200 },
  );
}

/** Imports a fresh service so the environment stubbed by the test is the one read. */
async function freshService() {
  vi.resetModules();
  return import('../src/services/ttsService.js');
}

describe('Gemini speech synthesis', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('reports 503 when no key is configured at all', async () => {
    vi.stubEnv('GEMINI_TTS_API_KEY', '');
    vi.stubEnv('GEMINI_TTS_API_KEY_2', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { synthesizeSpeech } = await freshService();
    // The error is read by shape, not by class: this test imports a fresh copy of
    // the module graph, so `instanceof` would compare against a different class.
    const error = (await synthesizeSpeech(`কোনো কী নেই ${Date.now()}`, 'bn-BD', 'FEMALE').catch(
      (e: unknown) => e,
    )) as { statusCode?: number; code?: string };

    expect(error.statusCode).toBe(503);
    expect(error.code).toBe('tts_unavailable');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the WAV Gemini produced, unchanged in shape', async () => {
    vi.stubEnv('GEMINI_TTS_API_KEY', 'test-key');
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        urls.push(url);
        return url.includes('/voices?') ? voicesResponse() : audioResponse();
      }),
    );

    const { synthesizeSpeech } = await freshService();
    const result = await synthesizeSpeech(`ধানের ব্লাস্ট রোগ ${Date.now()}।`, 'bn-BD', 'FEMALE');

    const hosts = urls.map((u) => new URL(u).host);
    expect(hosts.every((host) => host === 'generativelanguage.googleapis.com')).toBe(true);
    expect(result.mime_type).toBe('audio/wav');
    expect(result.voice).toBe('Kore');
    expect(result.voice_gender).toBe('FEMALE');
    expect(result.cache_tier).toBe('api');
    // A complete RIFF file, not headerless PCM: the app plays these bytes.
    expect(Buffer.from(result.audio_base64, 'base64').toString('ascii', 0, 4)).toBe('RIFF');
  });

  it('stitches a long answer into one WAV instead of sending one huge clip', async () => {
    vi.stubEnv('GEMINI_TTS_API_KEY', 'test-key');
    let synthesisCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes('/voices?')) return voicesResponse();
        synthesisCalls += 1;
        return audioResponse(240);
      }),
    );

    const { synthesizeSpeech } = await freshService();
    // Three sentences of ~300 characters each: two chunks at 500 characters.
    // The timestamp keeps a previous run's disk cache from answering instead.
    const sentence = `${Date.now()} ${'ধান পাতায় বাদামি দাগ দেখা যায় '.repeat(10)}।`;
    const result = await synthesizeSpeech(`${sentence}${sentence}${sentence}`, 'bn-BD', 'FEMALE');

    expect(synthesisCalls).toBeGreaterThan(1);
    const audio = Buffer.from(result.audio_base64, 'base64');
    expect(audio.toString('ascii', 0, 4)).toBe('RIFF');
    // One header, and every chunk's samples present: 240 samples per call.
    expect(audio.readUInt32LE(40)).toBe(synthesisCalls * 480);
  });

  it('falls back to the full model when the lite model is not available', async () => {
    vi.stubEnv('GEMINI_TTS_API_KEY', 'test-key');
    const models: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes('/voices?')) return voicesResponse();
        const model = new URL(url).pathname.split('/models/')[1]?.split(':')[0] ?? '';
        models.push(model);
        if (model === 'gemini-3.8-flash-lite-tts') {
          return new Response('{"error":{"code":404}}', { status: 404 });
        }
        return audioResponse();
      }),
    );

    const { synthesizeSpeech } = await freshService();
    const result = await synthesizeSpeech(`আগামীকাল বৃষ্টি হবে ${Date.now()}।`);

    expect(models).toContain('gemini-3.8-flash-lite-tts');
    expect(models).toContain('gemini-3.8-flash-tts');
    expect(result.mime_type).toBe('audio/wav');
  });

  it('uses the second key when the first one is out of quota', async () => {
    vi.stubEnv('GEMINI_TTS_API_KEY', 'first-key');
    vi.stubEnv('GEMINI_TTS_API_KEY_2', 'second-key');
    const keys: Array<string | null> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes('/voices?')) return voicesResponse();
        const key = new URL(url).searchParams.get('key');
        keys.push(key);
        if (key === 'first-key') return new Response('{"error":{"code":429}}', { status: 429 });
        return audioResponse();
      }),
    );

    const { synthesizeSpeech } = await freshService();
    const result = await synthesizeSpeech(`আলুর ঢলে পড়া রোগ ${Date.now()}।`);

    expect(keys).toContain('first-key');
    expect(keys).toContain('second-key');
    expect(result.voice_gender).toBe('FEMALE');
  });

  it('still speaks when the voice lookup is unavailable', async () => {
    vi.stubEnv('GEMINI_TTS_API_KEY', 'test-key');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes('/voices?')) throw new Error('ETIMEDOUT');
        return audioResponse();
      }),
    );

    const { synthesizeSpeech } = await freshService();
    const result = await synthesizeSpeech(`সরিষার জাব পোকা ${Date.now()}।`, 'bn-BD', 'MALE');

    expect(result.voice).toBe('Puck');
    expect(result.voice_gender).toBe('MALE');
  });

  it('asks Gemini to read text, not markup', async () => {
    vi.stubEnv('GEMINI_TTS_API_KEY', 'test-key');
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: { body?: unknown }) => {
        const url = String(input);
        if (url.includes('/voices?')) return voicesResponse();
        if (typeof init?.body === 'string') bodies.push(init.body);
        return audioResponse();
      }),
    );

    const { synthesizeSpeech } = await freshService();
    await synthesizeSpeech(`## 💧 সেচ **আজ** দিন\nদেখুন https://example.com ${Date.now()}`);

    const spoken = JSON.parse(bodies[0]!) as {
      contents: Array<{ parts: Array<{ text: string }> }>;
    };
    const text = spoken.contents[0]!.parts[0]!.text;
    expect(text).not.toContain('**');
    expect(text).not.toContain('#');
    expect(text).not.toContain('http');
    expect(text).toContain('সেচ');
  });

  it('keeps a decimal dose in one piece', () => {
    // "২.৫ মণ" is two point five maunds. Splitting on the period and rejoining
    // with a space sent the reader "২. ৫", which is a different dose.
    const chunks = chunkText('প্রতি বিঘায় ২.৫ মণ ছিটিয়ে দিন।');

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain('২.৫');
  });
});
