#!/usr/bin/env python3
"""WebScout competition entry point: a thin client for the resident engine server.

Match 4 contract (given by the organizers):
    python3 /app/app.py --find-id find_03 ...   ->   /app/output/find_03_output.json
    {"answer": "...", "source_urls": ["https://..."]}        (source_urls may be empty)
A wrong file name, a wrong place or a missing field scores 0, so a file is ALWAYS written.

What the organizers did not say is how the question text reaches us. So this script:
  * reads the question from the first of several likely flags (--query, --question, --find,
    --request, --task ...), else takes the longest multi-word text among the other arguments;
  * takes a start URL from --url (and similar flags), else the first http(s) URL found in any
    argument or inside the question text (the URL is then removed from the question);
  * ignores every argument it does not know, and never exits with an error.
Field names and the output path live in contract.json, so a correction is a one-file edit.

Standard library only: nothing here can replace the ROCm torch in the base image.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CONTRACT_PATH = os.environ.get("WEBSCOUT_CONTRACT", os.path.join(HERE, "contract.json"))
BUNDLE_PATH = os.environ.get("WEBSCOUT_BUNDLE", os.path.join(HERE, "..", "dist-server", "engine-server.mjs"))

DEFAULT_CONTRACT = {
    "outputDir": "/app/output",
    "outputFile": "{id}_output.json",
    "defaultId": "find",
    "fields": {"answer": "answer", "urls": "source_urls", "confidence": None},
    "engineUrl": "http://127.0.0.1:8765",
    "requestTimeoutSeconds": 27,
}

ID_FLAGS = ["--find-id", "--find_id", "--findid", "--query-id", "--query_id", "--task-id", "--task_id", "--id"]
QUESTION_FLAGS = [
    "--query", "--question", "--find", "--request", "--task", "--prompt", "--text", "--q",
    "--ask", "--goal", "--instruction", "--input-text", "--user-request",
]
URL_FLAGS = [
    "--url", "--start-url", "--start_url", "--start", "--seed", "--site", "--website",
    "--link", "--page", "--base-url",
]
OUTPUT_FLAGS = ["--output-dir", "--output_dir", "--out-dir", "--outdir", "--output"]

URL_RE = re.compile(r"https?://[^\s<>\"']+")


def load_contract(path=CONTRACT_PATH):
    contract = json.loads(json.dumps(DEFAULT_CONTRACT))
    try:
        with open(path, encoding="utf-8") as handle:
            loaded = json.load(handle)
        fields = {**contract["fields"], **(loaded.get("fields") or {})}
        contract.update({k: v for k, v in loaded.items() if not k.startswith("_")})
        contract["fields"] = fields
    except (OSError, ValueError, AttributeError):
        pass  # fall back to defaults; a broken contract file must not stop an answer
    return contract


def parse_args(argv):
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument(*ID_FLAGS, dest="find_id", default="")
    parser.add_argument(*QUESTION_FLAGS, dest="query", default="")
    parser.add_argument(*URL_FLAGS, dest="url", default="")
    parser.add_argument(*OUTPUT_FLAGS, dest="output", default="")
    parser.add_argument("--index", dest="index", nargs="?", const="", default=None)
    parser.add_argument("--corpus", dest="corpus", default="")
    parser.add_argument("--input", dest="input", default="")  # a batch file of tasks
    parser.add_argument("words", nargs="*")
    args, unknown = parser.parse_known_args(argv)  # tolerate arguments we do not know
    return args, unknown


def looks_like_question(text):
    text = (text or "").strip()
    return len(text.split()) >= 2 and not re.fullmatch(r"https?://\S+", text)


def pick_question(args, unknown):
    if args.query.strip():
        return args.query.strip()
    loose = list(args.words) + [item for item in unknown if not item.startswith("-")]
    loose += [item.split("=", 1)[1] for item in unknown if item.startswith("--") and "=" in item]
    candidates = [item for item in loose if looks_like_question(item)]
    return max(candidates, key=len).strip() if candidates else ""


def clean_url(url):
    return url.rstrip(".,;:!?)]}>\"'")


def find_url(args, unknown, question):
    if args.url.strip():
        return args.url.strip()
    for text in [question, *unknown, *args.words]:
        match = URL_RE.search(text or "")
        if match:
            return clean_url(match.group(0))
    return ""


def strip_urls(question):
    """Remove URLs from the question: they would only add junk search words."""
    text = URL_RE.sub(" ", question)
    text = re.sub(r"\s+([,.;:!?])", r"\1", re.sub(r"\s+", " ", text)).strip()
    return text if len(text.split()) >= 2 else question


def safe_id(value, default):
    cleaned = re.sub(r"[^A-Za-z0-9._-]", "_", (value or "").strip())
    return cleaned or default


def healthy(base_url, timeout=1.5):
    try:
        with urllib.request.urlopen(base_url + "/healthz", timeout=timeout) as response:
            return response.status == 200
    except (OSError, ValueError):
        return False


def ensure_engine(base_url, wait_seconds=None):
    """The container CMD normally starts the engine. If it is not up, start it once."""
    if wait_seconds is None:
        wait_seconds = float(os.environ.get("WEBSCOUT_ENGINE_WAIT", "10"))
    if healthy(base_url):
        return True
    if os.path.exists(BUNDLE_PATH):
        try:
            subprocess.Popen(
                ["node", BUNDLE_PATH],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
        except OSError:
            return False
    deadline = time.time() + wait_seconds
    while time.time() < deadline:
        if healthy(base_url):
            return True
        time.sleep(0.25)
    return False


def ask_engine(base_url, question, url, timeout):
    body = json.dumps({"question": question, "url": url or None}).encode("utf-8")
    request = urllib.request.Request(
        base_url + "/answer", data=body, headers={"content-type": "application/json"}, method="POST"
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def build_result(contract, payload):
    """Always returns a complete, well-typed record. Missing data becomes empty, never absent."""
    fields = contract["fields"]
    data = payload if isinstance(payload, dict) else {}
    answer = data.get("answer")
    answer = answer.strip() if isinstance(answer, str) else ""
    urls = data.get("sources") or data.get("source_urls") or []
    urls = [u for u in urls if isinstance(u, str) and u] if isinstance(urls, list) else []
    urls = list(dict.fromkeys(urls))  # no repeats, order kept
    confidence = data.get("confidence")
    confidence = float(confidence) if isinstance(confidence, (int, float)) else 0.0
    if not answer:
        urls, confidence = [], 0.0  # an empty answer never carries sources
    result = {fields["answer"]: answer, fields["urls"]: urls}
    if fields.get("confidence"):
        result[fields["confidence"]] = max(0.0, min(1.0, confidence))
    return result


def output_path(contract, find_id, output_arg=""):
    target = output_arg or os.environ.get("WEBSCOUT_OUTPUT") or contract["outputDir"]
    if target.lower().endswith(".json"):
        return target  # a full file path was given
    name = contract["outputFile"].replace("{id}", find_id).replace("{queryId}", find_id)
    return os.path.join(target, os.path.basename(name))


def write_result(path, result):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    temporary = path + ".tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(result, handle, ensure_ascii=False)
    os.replace(temporary, path)  # the grader never sees a half-written file


def answer_one(contract, question, url):
    base_url = os.environ.get("WEBSCOUT_ENGINE_URL", contract["engineUrl"]).rstrip("/")
    try:
        if not question.strip() or not ensure_engine(base_url):
            return build_result(contract, {})
        return build_result(contract, ask_engine(base_url, question, url, contract["requestTimeoutSeconds"]))
    except (OSError, ValueError, urllib.error.URLError):
        return build_result(contract, {})


def run_batch(contract, args):
    try:
        with open(args.input, encoding="utf-8") as handle:
            tasks = json.load(handle)
    except (OSError, ValueError):
        tasks = []
    for number, task in enumerate(tasks if isinstance(tasks, list) else [], start=1):
        task = task if isinstance(task, dict) else {}
        raw_id = task.get("find_id") or task.get("id") or task.get("query_id") or ""
        find_id = safe_id(str(raw_id), f"{contract['defaultId']}_{number:02d}")
        text = str(task.get("query") or task.get("question") or task.get("find") or task.get("request") or "")
        url = str(task.get("url") or "") or (clean_url(URL_RE.search(text).group(0)) if URL_RE.search(text) else "")
        result = answer_one(contract, strip_urls(text) if text else "", url)
        write_result(output_path(contract, find_id, args.output), result)


def main(argv=None):
    args, unknown = parse_args(sys.argv[1:] if argv is None else argv)
    contract = load_contract()

    if args.index is not None and not args.find_id and not args.query:
        return 0  # nothing to index: WebScout reads the live web

    if args.input:
        run_batch(contract, args)
        return 0

    find_id = safe_id(args.find_id, contract["defaultId"])
    question = pick_question(args, unknown)
    url = find_url(args, unknown, question)
    result = answer_one(contract, strip_urls(question) if question else "", url)
    write_result(output_path(contract, find_id, args.output), result)
    print(json.dumps({"id": find_id, **result}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:  # last resort: never crash the grader
        sys.exit(0)
