#!/usr/bin/env bash
# Loads the model through app/model_server.py on CPU (the CI runner has no GPU) and asks it
# one question. This proves the weights, the packages, the chat template and the JSON reply
# work together on Linux with CPython 3.14. It cannot prove ROCm or GPU use.
set -Eeuo pipefail

WORK="${WORK:-$PWD/.image-build}"
LAYER="${LAYER:-$WORK/layer}"
MODEL="${MODEL:-openbmb/MiniCPM5-2B}"
PY_FULL="${PY_FULL:-python:3.14}"
LOG="$WORK/smoke-model.log"
: > "$LOG"
exec > >(tee -a "$LOG") 2>&1

name="wsmodel"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
fail() { echo "::error title=model smoke test failed::$1"; exit 1; }
trap 'sleep 1; echo "::error title=model smoke test stopped near line ${LINENO}::$(tail -n 14 "$LOG" | tr "\n" "|" | head -c 1800)"' ERR

if [ ! -d "$LAYER/models/models--${MODEL//\//--}" ]; then
  echo "skipped: the weights are not baked into this image"
  trap - ERR
  exit 0
fi

# CPU torch from PyTorch's CPU index. The real image uses the ROCm torch from the base.
docker run -d --name "$name" \
  -v "$LAYER/app:/app:ro" -v "$LAYER/models:/models:ro" \
  -e PYTHONPATH=/app/site-packages -e PYTHONUNBUFFERED=1 -e HF_HUB_OFFLINE=1 \
  -e WEBSCOUT_MODEL="$MODEL" -e WEBSCOUT_MODEL_DIR=/models \
  "$PY_FULL" sh -c "pip install -q --no-cache-dir torch --index-url https://download.pytorch.org/whl/cpu && exec python3 /app/model_server.py" >/dev/null

ready=0
for _ in $(seq 1 120); do
  if docker exec "$name" python3 -c "import sys, urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=2).status == 200 else 1)" 2>/dev/null; then
    ready=1
    break
  fi
  [ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] || break
  sleep 5
done
if [ "$ready" != 1 ]; then
  docker logs "$name" 2>&1 | tail -n 25
  fail "the model server did not become ready"
fi
docker logs "$name" 2>&1 | grep '"event": "loaded"' | tail -n 1

docker exec -i "$name" python3 - <<'PY'
import json
import urllib.request

body = json.dumps({
    "model": "m",
    "temperature": 0,
    "max_tokens": 64,
    "messages": [
        {"role": "system", "content": "You extract one exact value from numbered passages. Reply with JSON only: {\"claims\":[{\"text\":\"<value>\",\"evidenceIds\":[\"ev-1\"]}]}"},
        {"role": "user", "content": "Question (fact): Who created the Python programming language?\n\nPassages:\n[ev-1] Python was created by Guido van Rossum and first released in 1991."},
    ],
}).encode()
request = urllib.request.Request("http://127.0.0.1:8000/v1/chat/completions", data=body, headers={"content-type": "application/json"})
reply = json.load(urllib.request.urlopen(request, timeout=300))
text = reply["choices"][0]["message"]["content"]
print("model said:", text.strip()[:300])
assert "Guido" in text, "the model did not return the expected value"
print("model reply ok")
PY
echo "model smoke test passed"
trap - ERR
