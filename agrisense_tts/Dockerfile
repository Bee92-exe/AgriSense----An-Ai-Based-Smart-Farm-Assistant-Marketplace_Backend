# Bangla speech sidecar.
#
# Piper runs VITS on ONNX Runtime: no TensorFlow, no Python 3.7, and a 77 MB
# voice instead of 628 MB of checkpoints. The HTTP contract is unchanged, so the
# API does not know the engine changed.
#
# Multi-arch on purpose — onnxruntime ships arm64 wheels, so the amd64 pin the
# TensorFlow image needed is gone. A build on an Apple Silicon host now produces
# a working container instead of one that fails at import.
FROM python:3.11-slim-bookworm

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

# libgomp1 is ONNX Runtime's OpenMP runtime; curl fetches the voice at build.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgomp1 curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt ./
RUN pip install --upgrade pip && pip install -r requirements.txt

# The voice is fetched at build time so the container starts without network
# access — compose puts this service on an internal network with no egress.
# 77 MB, from the Piper voice repository. Licence: see the MODEL_CARD alongside.
ARG VOICE_BASE=https://huggingface.co/rhasspy/piper-voices/resolve/main/bn/bn_BD/google/medium
RUN mkdir -p /models \
 && curl -fL --retry 3 --retry-delay 5 -o /models/bn_BD-google-medium.onnx \
      "$VOICE_BASE/bn_BD-google-medium.onnx" \
 && curl -fL --retry 3 --retry-delay 5 -o /models/bn_BD-google-medium.onnx.json \
      "$VOICE_BASE/bn_BD-google-medium.onnx.json"

COPY server.py /app/server.py

# Non-root: the voice is read once at startup and never written.
RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin appuser \
 && chown -R appuser:appuser /app /models
USER appuser

# The speaker defaults live in server.py (female 15, male 8) rather than here.
# Setting PIPER_SPEAKER_FEMALE in the image would mask a PIPER_SPEAKER passed at
# run time, so an existing deployment that sets only the old variable would be
# silently moved to 15 on upgrade. Both PIPER_SPEAKER (legacy, female) and
# PIPER_SPEAKER_FEMALE / PIPER_SPEAKER_MALE still override the defaults.
#
# 0.0.0.0 inside the container: the sidecar is only reachable on the compose
# network, never published to the host.
ENV PIPER_VOICE=/models/bn_BD-google-medium.onnx \
    BANGLA_TTS_HOST=0.0.0.0 \
    BANGLA_TTS_PORT=5050

EXPOSE 5050
# Loading the voice takes about half a second, so the start period is short.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request, sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:5050/health', timeout=3).status == 200 else 1)"

CMD ["python", "/app/server.py"]
