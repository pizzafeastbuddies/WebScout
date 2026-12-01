#!/usr/bin/env bash
# Smoke tests for the new image layer: everything except ROCm and the GPU.
# Runs on the CI runner after deploy/build-image.sh, on the layer folder it left behind.
# The python:3.14 images used here are NOT the ROCm base. They only prove that our files,
# our packages and the Node binary work on Linux with CPython 3.14.
set -Eeuo pipefail

WORK="${WORK:-$PWD/.image-build}"
LAYER="${LAYER:-$WORK/layer}"
MODEL="${MODEL:-openbmb/MiniCPM5-2B}"
MODEL_REV="${MODEL_REV:-42433e90dad95123ab87729fd7011e7110629556}"
PY_SLIM="${PY_SLIM:-python:3.14-slim}"
PY_FULL="${PY_FULL:-python:3.14}"
LOG="$WORK/smoke-layer.log"
: > "$LOG"
exec > >(tee -a "$LOG") 2>&1

cid=""
cleanup() { if [ -n "$cid" ]; then docker rm -f "$cid" >/dev/null 2>&1 || true; fi; }
trap cleanup EXIT
fail() { echo "::error title=smoke test failed::$1"; exit 1; }
trap 'sleep 1; echo "::error title=smoke test stopped near line ${LINENO}::$(tail -n 14 "$LOG" | tr "\n" "|" | head -c 1800)"' ERR

[ -d "$LAYER/app/site-packages" ] || fail "no layer found at $LAYER"

echo "== 1. The packages import under CPython 3.14 on Linux"
docker run --rm -v "$LAYER/app/site-packages:/sp:ro" -e PYTHONPATH=/sp "$PY_SLIM" python -c "
import transformers, tokenizers, safetensors, huggingface_hub, numpy, regex, yaml, jinja2, pydantic
print('imports ok: transformers', transformers.__version__, '| numpy', numpy.__version__)
"

if [ -d "$LAYER/models/models--${MODEL//\//--}" ]; then
  echo "== 2. The baked weights load offline, and the chat template turns thinking off"
  docker run --rm -v "$LAYER/app/site-packages:/sp:ro" -v "$LAYER/models:/models:ro" \
    -e PYTHONPATH=/sp -e HF_HUB_OFFLINE=1 -e MODEL="$MODEL" -e MODEL_REV="$MODEL_REV" "$PY_SLIM" python -c "
import os
from transformers import AutoTokenizer
tok = AutoTokenizer.from_pretrained(os.environ['MODEL'], cache_dir='/models', revision=os.environ['MODEL_REV'])
prompt = tok.apply_chat_template([{'role': 'user', 'content': 'hi'}], tokenize=False, add_generation_prompt=True, enable_thinking=False)
print('prompt tail:', repr(prompt[-48:]))
assert '</think>' in prompt, 'thinking is not switched off'
"
else
  echo "== 2. skipped: the weights are not baked into this image"
fi

echo "== 3. start.sh keeps a container running, and app.py answers through the engine"
rm -rf "$WORK/appcopy"
cp -r "$LAYER/app" "$WORK/appcopy"   # app.py writes its output next to it, so work on a copy
cid="$(docker run -d \
  -v "$WORK/appcopy:/app" \
  -v "$LAYER/usr/local/bin/node:/usr/local/bin/node:ro" \
  -e PYTHONPATH=/app/site-packages \
  -e WEBSCOUT_BUNDLE=/app/dist-server/engine-server.mjs \
  "$PY_FULL" /app/start.sh)"

for _ in $(seq 1 40); do
  if docker exec "$cid" python3 -c "import sys, urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8765/healthz', timeout=2).status == 200 else 1)" 2>/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
[ "${ready:-0}" = 1 ] || { docker logs "$cid" 2>&1 | tail -n 20; fail "the engine did not start inside the container"; }
echo "engine is up"

# Match 4 contract: --find-id find_NN  ->  /app/output/find_NN_output.json with "answer" and "source_urls".
# Here the output goes to /tmp/out only because /app is a copy owned by this script.
docker exec "$cid" python3 /app/app.py --find-id find_91 --query "Who painted the Mona Lisa?" --output-dir /tmp/out
docker exec "$cid" python3 -c "
import json
d = json.load(open('/tmp/out/find_91_output.json'))
assert set(d) == {'answer', 'source_urls'}, d
assert isinstance(d['answer'], str) and isinstance(d['source_urls'], list), d
print('app.py output ok:', json.dumps(d)[:240])
"
docker exec "$cid" python3 /app/app.py --find-id find_92 --output-dir /tmp/out >/dev/null
docker exec "$cid" python3 -c "
import json
d = json.load(open('/tmp/out/find_92_output.json'))
assert d == {'answer': '', 'source_urls': []}, d
print('empty answer ok')
"
# The default output folder must be the one the grader reads.
docker exec "$cid" python3 -c "
import json, sys
sys.path.insert(0, '/app')
import app
c = app.load_contract()
assert c['outputDir'] == '/app/output' and c['outputFile'] == '{id}_output.json', c
print('contract ok: /app/output/<find-id>_output.json')
"
[ "$(docker inspect -f '{{.State.Running}}' "$cid")" = true ] || fail "the container stopped on its own"
echo "all layer smoke tests passed"
trap - ERR
