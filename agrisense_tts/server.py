"""Bangla speech synthesis sidecar for AgriSense.

Wraps Piper — VITS inference on ONNX Runtime — behind the same tiny HTTP API the
previous TensorFlow 1.14 sidecar exposed, so the Node backend needs no change.

Why the engine changed: the old sidecar ran `bangla-tts` on TensorFlow 1.14 and
Python 3.7. That stack is unmaintainable — TF 1.14 is from 2019, carries 93
published CVEs that cannot be patched away, needs Python 3.7 (end of life), and
ships 628 MB of weights that take ~20 s to load and ~0.25 s per character to run.
This one is a 77 MB ONNX voice, loads in half a second, and synthesises at about
0.02 s per character.

    GET  /health      -> {"status": "ok", "model_loaded": true}
    POST /synthesize  {"text": "...", "gender": "FEMALE"|"MALE"} ->
                      {"audio_base64", "mime_type", "voice", "language",
                       "gender", "seconds", "elapsed_seconds"}

`gender` is optional and defaults to FEMALE, so a caller that predates it keeps
the voice the app always had.
"""

import base64
import io
import json
import os
import sys
import threading
import time
import traceback
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VOICE_PATH = os.environ.get("PIPER_VOICE", "/models/bn_BD-google-medium.onnx")
PORT = int(os.environ.get("BANGLA_TTS_PORT", "5050"))
HOST = os.environ.get("BANGLA_TTS_HOST", "127.0.0.1")

# The voice is multi-speaker (16). Measured median F0 for every speaker, by
# autocorrelation over voiced frames:
#
#   female-range  12 = 259 Hz   15 = 240 Hz   11 = 168 Hz
#   ambiguous      3 = 162 Hz   10 = 156 Hz    6 = 155 Hz
#   male-range    14 = 155 Hz    7 = 153 Hz    2 = 153 Hz   13 = 153 Hz
#                  1 = 152 Hz    8 = 152 Hz    5 = 149 Hz    4 = 147 Hz
#                  0 = 135 Hz    9 = 130 Hz
#
# 15 is the app's long-standing voice and stays the default. 8 is the male pick:
# it sits in the middle of a flat 147-155 Hz cluster, so it sounds like an adult
# man rather than a caricature, and it renders clean (peak within range, under
# 0.01% clipped samples). 9 is the deepest but is an outlier even within that
# cluster, which usually means it was the least-trained speaker.
#
# These are model facts, so they live here and not in the Node backend: swapping
# the voice model should not require editing the API. Both are overridable.
SPEAKERS = {
    "FEMALE": int(os.environ.get("PIPER_SPEAKER_FEMALE", os.environ.get("PIPER_SPEAKER", "15"))),
    "MALE": int(os.environ.get("PIPER_SPEAKER_MALE", "8")),
}
DEFAULT_GENDER = os.environ.get("PIPER_DEFAULT_GENDER", "FEMALE").strip().upper()
if DEFAULT_GENDER not in SPEAKERS:
    DEFAULT_GENDER = "FEMALE"

# The API caps a treatment at 1800 characters; leave room for the envelope.
MAX_BODY = 64000
MAX_CHARS = 2000

from piper import PiperVoice, SynthesisConfig  # noqa: E402

# ONNX Runtime sessions are not safe to drive from two threads at once.
_lock = threading.Lock()
_voice = None


def _load():
    """Loads the voice once. Raises at startup rather than per request."""
    if not os.path.isfile(VOICE_PATH):
        sys.exit("missing voice model: %s" % VOICE_PATH)
    return PiperVoice.load(VOICE_PATH, config_path=VOICE_PATH + ".json")


def synthesize(text, speaker_id):
    """Returns (wav bytes, duration in seconds) for the given text.

    The duration is read from the written stream rather than derived from the
    byte count: that would count the header and assume the sample rate.
    """
    with _lock:
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as wav:
            _voice.synthesize_wav(text, wav, syn_config=SynthesisConfig(speaker_id=speaker_id))
            frames = wav.getnframes()
            rate = wav.getframerate()
        return buffer.getvalue(), (frames / float(rate) if rate else 0.0)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.split("?")[0] == "/health":
            self._json(200, {"status": "ok", "model_loaded": _voice is not None})
        else:
            self._json(404, {"error": "not_found"})

    def do_POST(self):
        if self.path.split("?")[0] != "/synthesize":
            self._json(404, {"error": "not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BODY:
                self._json(400, {"error": "bad_request"})
                return
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                self._json(400, {"error": "bad_json"})
                return
            text = (payload.get("text") or "").strip()
            if not text:
                self._json(400, {"error": "text_required"})
                return
            if len(text) > MAX_CHARS:
                self._json(400, {"error": "text_too_long"})
                return

            # Absent means "the caller does not care", which is the old
            # behaviour. Present but unrecognised is a caller bug and says so,
            # rather than quietly rendering the wrong voice.
            gender = (payload.get("gender") or DEFAULT_GENDER)
            gender = str(gender).strip().upper()
            if gender not in SPEAKERS:
                self._json(400, {"error": "unknown_gender"})
                return
            speaker_id = SPEAKERS[gender]

            started = time.time()
            audio, seconds = synthesize(text, speaker_id)
            self._json(
                200,
                {
                    "audio_base64": base64.b64encode(audio).decode("ascii"),
                    "mime_type": "audio/wav",
                    "voice": "bn_BD-google-medium#%d" % speaker_id,
                    "language": "bn-BD",
                    "gender": gender,
                    "seconds": round(seconds, 2),
                    "elapsed_seconds": round(time.time() - started, 2),
                },
            )
        except Exception:
            traceback.print_exc()
            self._json(500, {"error": "synthesis_failed"})

    def log_message(self, fmt, *args):
        sys.stderr.write("[tts] %s\n" % (fmt % args))


def main():
    global _voice
    print("[tts] loading voice from %s" % VOICE_PATH, flush=True)
    _voice = _load()
    print("[tts] ready on http://%s:%d" % (HOST, PORT), flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
