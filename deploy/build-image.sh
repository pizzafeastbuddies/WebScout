#!/usr/bin/env bash
# Builds the AMD AI League image and pushes it to Docker Hub WITHOUT unpacking the ROCm base.
#
# Why this way
#   The mandated base (rocm/pytorch) has one 18.6 GB compressed layer. GitHub's registry
#   refuses layers over 10 GB, and neither a laptop nor a free CI disk can unpack ~45 GB.
#   `crane append` adds ONE new layer on top of the base by editing the manifest. Docker Hub
#   mounts the base layers from rocm/pytorch instead of uploading them, so the base layers keep
#   their exact digests (the harness checks layer identity). No squash, no flatten.
#
# Needs (environment, from GitHub secrets, masked in logs, never printed):
#   IMAGE_REPO       "dockerhub-user/name", all lower case
#   DOCKERHUB_TOKEN  a Docker Hub access token with Read & Write
# Run from the repository root, after `npm run build:server`.
set -Eeuo pipefail

BASE="${BASE:-rocm/pytorch:rocm10.0_ubuntu26.04_py3.14_pytorch_release_2.13.0}"
BASE_REPO="${BASE%%:*}"
MODEL="${MODEL:-openbmb/MiniCPM5-2B}"
MODEL_REV="${MODEL_REV:-42433e90dad95123ab87729fd7011e7110629556}"
NODE_VERSION="${NODE_VERSION:-v22.23.5}"
NODE_SHA256="${NODE_SHA256:-cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8}"
CRANE_VERSION="${CRANE_VERSION:-v0.22.1}"
TAG="${TAG:-m4}"
MAX_GIB="${MAX_GIB:-58}"      # the contest limit is 60 GiB uncompressed; keep a margin
BAKE_NEEDS_GIB="${BAKE_NEEDS_GIB:-6}"   # weights 4.7 + packages 0.7 + node 0.2 + margin

ROOT="$PWD"
WORK="$ROOT/.image-build"
LAYER="$WORK/layer"
LOG="$WORK/build.log"
mkdir -p "$WORK"
: > "$LOG"
exec > >(tee -a "$LOG") 2>&1

step() { echo "::group::$*"; echo "[$(date -u +%H:%M:%S)] $*"; }
done_step() { echo "::endgroup::"; }
fail() { echo "::error title=image build failed::$1"; exit 1; }
# Any unexpected failure becomes a readable annotation (Actions logs are not readable without
# a login, but annotations are).
trap 'sleep 1; echo "::error title=image build stopped near line ${LINENO}::$(tail -n 14 "$LOG" | tr "\n" "|" | head -c 1800)"' ERR

[ -n "${IMAGE_REPO:-}" ]      || fail "Secret IMAGE_REPO is not set"
[ -n "${DOCKERHUB_TOKEN:-}" ] || fail "Secret DOCKERHUB_TOKEN is not set"
printf '%s' "$IMAGE_REPO" | grep -Eq '^[a-z0-9][a-z0-9_.-]*/[a-z0-9][a-z0-9_.-]*$' \
  || fail "IMAGE_REPO must look like user/name, all lower case"
echo "::add-mask::${IMAGE_REPO}"
echo "::add-mask::${IMAGE_REPO%%/*}"
echo "::add-mask::${IMAGE_REPO##*/}"
[ -f dist-server/engine-server.mjs ] || fail "dist-server/engine-server.mjs is missing: run npm run build:server first"
TARGET="docker.io/${IMAGE_REPO}:${TAG}"
export WORK LAYER

# ---------------------------------------------------------------- crane
step "Install crane ${CRANE_VERSION} (checksum checked)"
cd "$WORK"
mkdir -p bin
asset="go-containerregistry_Linux_x86_64.tar.gz"
curl -fsSL --retry 3 -o "$asset" "https://github.com/google/go-containerregistry/releases/download/${CRANE_VERSION}/${asset}"
curl -fsSL --retry 3 -o crane.sums "https://github.com/google/go-containerregistry/releases/download/${CRANE_VERSION}/checksums.txt"
grep " ${asset}\$" crane.sums | sha256sum -c -
tar -xzf "$asset" -C bin crane
CRANE="$WORK/bin/crane"
"$CRANE" version
printf '%s' "$DOCKERHUB_TOKEN" | "$CRANE" auth login index.docker.io -u "${IMAGE_REPO%%/*}" --password-stdin
done_step

# ---------------------------------------------------------------- size of the base
step "Measure the base image (streamed, nothing is written to disk)"
"$CRANE" manifest "$BASE" > base.manifest.json
n="$(jq '.layers | length' base.manifest.json)"
[ "$n" -gt 0 ] || fail "the base manifest has no layers"
if [ -n "${BASE_GIB:-}" ]; then
  base_gib="$BASE_GIB"
  echo "using the given base size: ${base_gib} GiB"
else
  rm -rf sizes; mkdir -p sizes
  pids=()
  for i in $(seq 0 $((n - 1))); do
    digest="$(jq -r ".layers[$i].digest" base.manifest.json)"
    media="$(jq -r ".layers[$i].mediaType" base.manifest.json)"
    case "$media" in
      *gzip) decode="gzip -dc" ;;
      *zstd) decode="zstd -dc" ;;
      *)     decode="cat" ;;
    esac
    ( set -o pipefail; "$CRANE" blob "${BASE_REPO}@${digest}" | $decode | wc -c > "sizes/$i" ) &
    pids+=("$!")
  done
  for p in "${pids[@]}"; do wait "$p" || fail "could not read a base layer"; done
  base_gib="$(cat sizes/* | awk '{ s += $1 } END { printf "%.2f", s / 1073741824 }')"
  echo "base image: ${base_gib} GiB uncompressed in ${n} layers"
fi
done_step

# ---------------------------------------------------------------- the new layer
step "Assemble the new layer"
rm -rf "$LAYER"
mkdir -p "$LAYER/app/dist-server" "$LAYER/app/output" "$LAYER/usr/local/bin" "$LAYER/models"
cp "$ROOT/app/app.py" "$ROOT/app/contract.json" "$ROOT/app/start.sh" "$ROOT/app/model_server.py" "$LAYER/app/"
cp "$ROOT/dist-server/engine-server.mjs" "$LAYER/app/dist-server/"
chmod 755 "$LAYER/app/start.sh" "$LAYER/app/app.py" "$LAYER/app/model_server.py"
chmod 777 "$LAYER/app/output"
chmod 755 "$LAYER/usr" "$LAYER/usr/local" "$LAYER/usr/local/bin" "$LAYER/models"

echo "-- Python packages for CPython 3.14 on Linux (wheels only, no dependency solving)"
python3 -m venv "$WORK/venv"
PY="$WORK/venv/bin/python"
"$PY" -m pip install --quiet --upgrade pip
platforms=()
for v in 17 24 27 28 31 34 35 36 38 39; do platforms+=(--platform "manylinux_2_${v}_x86_64"); done
platforms+=(--platform manylinux2014_x86_64 --platform manylinux2010_x86_64 --platform manylinux1_x86_64 --platform linux_x86_64)
"$PY" -m pip install --quiet --no-deps --only-binary=:all: \
  --target "$LAYER/app/site-packages" \
  --implementation cp --python-version 3.14 "${platforms[@]}" \
  -r "$ROOT/app/requirements.txt"
find "$LAYER/app/site-packages" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true
du -sh "$LAYER/app/site-packages" | cut -f1 | sed 's/^/packages: /'

echo "-- Node ${NODE_VERSION} (checksum checked)"
curl -fsSL --retry 3 -o node.tar.xz "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.xz"
echo "${NODE_SHA256}  node.tar.xz" | sha256sum -c -
tar -xJf node.tar.xz --strip-components=2 -C "$LAYER/usr/local/bin" "node-${NODE_VERSION}-linux-x64/bin/node"
chmod 755 "$LAYER/usr/local/bin/node"
"$LAYER/usr/local/bin/node" --version

bake=0
if awk -v b="$base_gib" -v need="$BAKE_NEEDS_GIB" -v max="$MAX_GIB" 'BEGIN { exit !(b + need <= max) }'; then bake=1; fi
if [ "$bake" = 1 ]; then
  echo "-- Model weights ${MODEL} @ ${MODEL_REV:0:8} go inside the image (size allows it)"
  "$PY" -m pip install --quiet huggingface_hub
  cat > fetch_model.py <<'PY'
import os, sys
from huggingface_hub import snapshot_download

path = snapshot_download(os.environ["MODEL"], revision=os.environ["MODEL_REV"], cache_dir=sys.argv[1])
print("model files in", path)
PY
  for attempt in 1 2 3; do
    MODEL="$MODEL" MODEL_REV="$MODEL_REV" "$PY" fetch_model.py "$LAYER/models" && break
    [ "$attempt" = 3 ] && fail "the model download failed 3 times"
    sleep 10
  done
  du -sh "$LAYER/models" | cut -f1 | sed 's/^/weights: /'
else
  echo "-- The base is ${base_gib} GiB, so the weights are NOT baked in: the container downloads them at start"
fi

echo "-- Pack the layer"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime='2026-12-01 00:00:00 UTC' \
  -cf "$WORK/layer.tar" -C "$LAYER" app usr models
layer_bytes="$(stat -c %s "$WORK/layer.tar")"
total_gib="$(awk -v b="$base_gib" -v l="$layer_bytes" 'BEGIN { printf "%.2f", b + l / 1073741824 }')"
echo "new layer: $(awk -v l="$layer_bytes" 'BEGIN { printf "%.2f", l / 1073741824 }') GiB; image total: ${total_gib} GiB uncompressed (limit 60)"
awk -v t="$total_gib" -v max="$MAX_GIB" 'BEGIN { exit !(t <= max) }' \
  || fail "the image would be ${total_gib} GiB, over the ${MAX_GIB} GiB safety limit"
done_step

# ---------------------------------------------------------------- push
step "Push: append the layer to the base (base layers are mounted, not uploaded)"
cd "$WORK"
"$CRANE" append -b "$BASE" -f "$WORK/layer.tar" -t "$TARGET"
env_args=(
  -e PYTHONPATH=/app/site-packages
  -e PYTHONUNBUFFERED=1
  -e "WEBSCOUT_MODEL=${MODEL}"
  -e WEBSCOUT_MODEL_DIR=/models
  -e WEBSCOUT_BUNDLE=/app/dist-server/engine-server.mjs
  -e WEBSCOUT_OUTPUT=/app/output
  -e WEBSCOUT_PORT=8765
)
if [ "$bake" = 1 ]; then env_args+=(-e HF_HUB_OFFLINE=1); fi
"$CRANE" mutate "$TARGET" -t "$TARGET" "${env_args[@]}" -w /app --cmd /app/start.sh
done_step

# ---------------------------------------------------------------- checks on what was pushed
step "Check the pushed image"
"$CRANE" manifest "$TARGET" > final.manifest.json
jq -r '.layers[].digest' base.manifest.json > base.layers
jq -r '.layers[].digest' final.manifest.json > final.layers
nb="$(wc -l < base.layers)"
nf="$(wc -l < final.layers)"
[ "$nf" -eq $((nb + 1)) ] || fail "expected $((nb + 1)) layers, found ${nf}"
head -n "$nb" final.layers | diff -q - base.layers >/dev/null \
  || fail "the first ${nb} layers are not the unchanged base layers"
echo "layer identity: the first ${nb} layers are exactly the ${BASE_REPO} layers; 1 layer added"
"$CRANE" config "$TARGET" | jq -c '{Cmd: .config.Cmd, WorkingDir: .config.WorkingDir, Env: .config.Env}'

# Anonymous check: no login, fresh config dir. This is what the grader will do.
anon="$(mktemp -d)"
if DOCKER_CONFIG="$anon" "$CRANE" manifest "$TARGET" >/dev/null 2>&1; then
  echo "::notice title=public pull::The image can be pulled with no login. It is public."
else
  echo "::warning title=not public yet::The image cannot be pulled without a login. Set the Docker Hub repository to Public."
fi
echo "::notice title=image pushed::Layers: ${nf}. Uncompressed size: ${total_gib} GiB. Weights inside: $([ "$bake" = 1 ] && echo yes || echo no)."
done_step
trap - ERR
