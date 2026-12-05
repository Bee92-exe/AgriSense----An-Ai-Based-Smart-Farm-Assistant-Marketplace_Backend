# Voice: Gemini TTS and Gemini speech-to-text

Status: implemented on `feat/gemini-voice`. This replaces both speech engines the
API used before — Google Cloud Text-to-Speech and the `agrisense_tts/` Piper
sidecar — with Gemini, on the key this project already uses.

## Why

- **Cloud TTS needed a second vendor key.** `GOOGLE_TTS_API_KEY` is a different
  product from the Gemini AI Studio key; a deployment that had one usually did
  not have the other, and the app fell back to a phone voice.
- **The Piper sidecar was too slow to be usable.** Griffin-Lim on a CPU runs at
  roughly 0.25 s per character, so a 1800-character treatment needed minutes, and
  one lock serialised every request. The endpoint's own timeout had to be ten
  minutes to cover the worst case it accepted.
- **Many phones in Bangladesh have no Bangla voice at all**, so device TTS
  silently reads Bangla with an English voice. That is why the server voice is
  the primary one and the device voice is the fallback.

## What is unchanged

These are the app's contract and must not drift:

- `POST /api/voice/speak` (`/api/ai/tts`) stays, with the same request fields
  (`text`, `language`, `voice`/`voice_gender`) and the same response fields
  (`success`, `audio_base64`, `mime_type`, `voice`, `language`, `voice_gender`,
  `cached`, `cache_tier`). Flutter reads only `audio_base64` and `mime_type`.
- `MAX_CHARS = 1800` per request, still rejected as a 400 above that.
- The two-tier cache survives, now holding `.wav` entries.
- "Speech is not configured" is still `503 tts_unavailable`, and that 503 is
  still what makes `ServerTtsSpeaker` hand the text to the device voice.
- `POST /api/voice/transcribe` stays multipart `audio` + `language`, same
  response fields.

## What changed

### Model and voice

- Default model `gemini-3.8-flash-lite-tts` (Google's recommendation for reading
  long text aloud), falling back to `gemini-3.8-flash-tts`.
  `gemini-2.5-flash-preview-tts` is a preview model that can be withdrawn, and
  `gemini-3.1-flash-tts-preview` was shut down on 17 November 2026.
- **No `speechConfig.languageCode`.** The 3.8 TTS models detect the language from
  the text, and the only voice instruction that applies is the prebuilt voice
  name. Bangla is supported by both models.
- **No hard-coded voice.** The 30 prebuilt voices are documented by character
  ("Firm", "Bright"), not by gender, so the gender filter of the Voices API
  decides: `GET /v1beta/voices?gender=female|male&type=prebuilt`. `Kore` and
  `Puck` are the fallback when that lookup is unavailable. The response's
  `voice_gender` reports the voice that was actually used, not the request.

### Audio format

- Unary `generateContent` returns a complete WAV (24 kHz, mono, 16-bit, RIFF) by
  default. Raw L16 is the *streaming* default and is not used here, so there is
  no PCM-header-wrapping branch: the bytes are passed through.
- No MP3 output exists, so a response is roughly 48 KB/s instead of ~12 KB/s.
  Everything that was sized for MP3 was resized:
  - `CHUNK_CHARS = 500` per Gemini call, stitched server-side into one WAV, so a
    single chunk cannot become a multi-megabyte response or outlive the deadline.
  - `MEM_CACHE_LIMIT = 40` (~60 MB) rather than 200 entries.
  - `DISK_CACHE_MAX_FILES = 300` (~450 MB) rather than 2000.
  - The Flutter client chunks at 500 characters rather than 1700, so playback of
    a long answer starts after the first short clip instead of after a huge one.

### Timeouts

- 60 s per Gemini call. Reading a 500-character chunk is a few seconds; the
  deadline only exists so a stalled socket cannot outlive the request.
- 30 s for transcription (was 20 s), because a 15-second utterance takes longer
  to read than a text prompt.
- Flutter's speech request now allows 60 s instead of the client's default 25 s.

### Keys

- `GEMINI_TTS_API_KEY` (falls back to `GEMINI_API_KEY`) keeps read-aloud off the
  diagnosis quota.
- `GEMINI_TTS_API_KEY_2` is optional and is tried when the first key answers 429
  or 403, so one key's daily limit cannot stop a demonstration.
- `GEMINI_STT_API_KEY` does the same for voice-command transcription.

### Text that gets spoken

Gemini reads its input verbatim, so markdown, emoji and URLs were being read
aloud. `speechText()` projects the answer onto plain speech before it is
synthesised: code fences, links, markup, bullets and emoji are removed, and
whitespace is collapsed. Bangla digits and "।" are kept.

### Voice commands

Voice commands were transcribed by Android's on-device recogniser tuned for
standard Bangla, which is why regional dialect commands were misheard. The app
now records the utterance and posts it to `POST /api/voice/transcribe` (Gemini
audio understanding, which is specifically instructed to preserve dialect
spelling and farm vocabulary), falling back to the device recogniser when the
microphone cannot be opened.

Recording uses `record` streaming 16 kHz mono PCM, wrapped in a WAV header in
the app, so the server needs no new format support.

## Rollback

`agrisense_tts/` and its `docker-compose.yml` service are untouched. Reverting
the commit restores the previous provider chain — the sidecar process is never
deleted, and the compose override (`BANGLA_TTS_URL`, `TTS_VOICE_TAG`) is simply
ignored by this version.

## What this does not fix

- **Bangla pronunciation quality is unverified.** No automated check can say
  whether "ঢলে পড়া" is read correctly. Listen to one treatment answer, one news
  article and one market result before showing this to anyone.
- **Latency is unverified against the real API.** The budget above is reasoning,
  not a measurement; check the first chunk's time to first audio on a phone.
- **Pricing and the free-tier limits are not in this document.** Confirm them on
  the account the demo will use; the second key exists because those limits are
  real.
- **Barge-in and streaming playback are out of scope.** This is one clip per
  chunk, played in order.
