#!/usr/bin/env python3
"""Minimal OpenAI-compatible model server for WebScout (resident, loads the model once).

Endpoints (what engine/adapters/openaiCompatible.ts calls):
  GET  /health            -> 200 when the model is loaded
  GET  /v1/models         -> {"data":[{"id": <model>}]}
  POST /v1/chat/completions {"messages":[...], "temperature":0, "max_tokens":N}

No vLLM, no framework: transformers + the ROCm torch that ships in the base image.
Install transformers with `pip install --no-deps` so pip never swaps in a CUDA torch.

Model choice is measured, not assumed: on the 36-question benchmark (2026-11-29, via AMD
Token Lab) MiniCPM5-2B scored 25/33 vs 20/33 for Qwen3.8-27B, at ~2 s per call. It is
Apache-2.0, ~4.7 GB of bf16 weights, standard LlamaForCausalLM (no remote code).

NOT YET RUN ON AN AMD GPU (no pool access). Tested on CPU only. Environment:
  WEBSCOUT_MODEL           Hugging Face id (default openbmb/MiniCPM5-2B)
  WEBSCOUT_MODEL_REVISION  commit to load (default: the pinned, tested one)
  WEBSCOUT_MODEL_DIR       weights cache (default /models)
  WEBSCOUT_MODEL_PORT      default 8000 (127.0.0.1 only)
  WEBSCOUT_MAX_NEW         max new tokens (default 128)
"""

import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL_ID = os.environ.get("WEBSCOUT_MODEL", "openbmb/MiniCPM5-2B")
# Pinned so the weights cannot change under us. Only applies to the default model.
PINNED = {"openbmb/MiniCPM5-2B": "42433e90dad95123ab87729fd7011e7110629556"}
REVISION = os.environ.get("WEBSCOUT_MODEL_REVISION") or PINNED.get(MODEL_ID)
MODEL_DIR = os.environ.get("WEBSCOUT_MODEL_DIR", "/models")
PORT = int(os.environ.get("WEBSCOUT_MODEL_PORT", "8000"))
# 128 leaves room for a pretty-printed JSON reply; a compact one is ~25 tokens.
MAX_NEW = int(os.environ.get("WEBSCOUT_MAX_NEW", "128"))
MAX_BODY = 256 * 1024

state = {"ready": False, "model": None, "tokenizer": None, "device": "cpu", "lock": threading.Lock()}


def log(**fields):
    print(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%S"), **fields}), flush=True)


def load():
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer

    version = torch.__version__
    if "rocm" not in version and "hip" not in version.lower() and not getattr(torch.version, "hip", None):
        # Not fatal for a dry run, but in the container this means pip replaced ROCm torch.
        log(event="warning", message="torch does not look like a ROCm build", torch=version)
    device = "cuda" if torch.cuda.is_available() else "cpu"  # ROCm GPUs appear as "cuda" in torch
    gpu = torch.cuda.get_device_name(0) if device == "cuda" else None
    started = time.time()
    tokenizer = AutoTokenizer.from_pretrained(MODEL_ID, cache_dir=MODEL_DIR, revision=REVISION)
    model = AutoModelForCausalLM.from_pretrained(
        MODEL_ID, cache_dir=MODEL_DIR, revision=REVISION, dtype=torch.bfloat16 if device == "cuda" else torch.float32
    ).to(device)
    model.eval()
    state.update(model=model, tokenizer=tokenizer, device=device)
    load_seconds = round(time.time() - started, 1)

    # Warm-up: the first generation compiles kernels and allocates the cache. Doing it now
    # keeps that cost out of the first timed question.
    warm_started = time.time()
    generate([{"role": "user", "content": 'Reply with JSON only: {"claims":[]}'}], 8)
    state["ready"] = True

    vram = round(torch.cuda.max_memory_allocated() / 2**30, 2) if device == "cuda" else 0
    log(
        event="loaded",
        model=MODEL_ID,
        revision=REVISION,
        device=device,
        gpu=gpu,
        torch=version,
        load_seconds=load_seconds,
        warmup_seconds=round(time.time() - warm_started, 1),
        vram_peak_gib=vram,
    )


def generate(messages, max_new):
    import torch

    tokenizer, model = state["tokenizer"], state["model"]
    # enable_thinking=False: MiniCPM5 and Qwen3 templates then answer directly instead of
    # reasoning first (slower, and a long <think> block can crowd out the JSON reply).
    # Templates that do not know the flag ignore it.
    prompt = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True, enable_thinking=False)
    inputs = tokenizer(prompt, return_tensors="pt").to(state["device"])
    with state["lock"], torch.no_grad():  # one generation at a time keeps VRAM predictable
        output = model.generate(**inputs, max_new_tokens=max_new, do_sample=False, pad_token_id=tokenizer.eos_token_id)
    return tokenizer.decode(output[0][inputs["input_ids"].shape[1]:], skip_special_tokens=True)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, body):
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            return self.reply(200 if state["ready"] else 503, {"ready": state["ready"], "device": state["device"]})
        if self.path == "/v1/models":
            return self.reply(200, {"data": [{"id": MODEL_ID}]})
        return self.reply(404, {"error": "not_found"})

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            return self.reply(404, {"error": "not_found"})
        if not state["ready"]:
            return self.reply(503, {"error": "loading"})
        try:
            length = int(self.headers.get("content-length", 0))
            if length > MAX_BODY:
                return self.reply(413, {"error": "too_large"})
            request = json.loads(self.rfile.read(length))
            messages = [m for m in request.get("messages", []) if isinstance(m, dict)]
            max_new = min(int(request.get("max_tokens") or MAX_NEW), 256)
            started = time.time()
            text = generate(messages, max_new)
            vram = 0
            if state["device"] == "cuda":
                import torch

                vram = round(torch.cuda.max_memory_allocated() / 2**30, 2)
            log(event="completion", ms=int((time.time() - started) * 1000), chars=len(text), vram_peak_gib=vram)
            return self.reply(200, {"model": MODEL_ID, "choices": [{"index": 0, "message": {"role": "assistant", "content": text}}]})
        except Exception as error:  # never crash the server on one bad request
            log(event="error", message=str(error)[:200])
            return self.reply(500, {"error": "generation_failed"})


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    log(event="listening", port=PORT, model=MODEL_ID)
    try:
        load()
    except Exception as error:
        log(event="load_failed", message=str(error)[:300])
        return 1
    threading.Event().wait()  # keep serving
    return 0


if __name__ == "__main__":
    sys.exit(main())
