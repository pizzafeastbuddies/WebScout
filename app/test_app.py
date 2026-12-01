"""Offline contract tests for app.py. Run: python -m unittest discover -s app -p "test_*.py" """

import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

import app

QUESTION = "What is the capital of Chile?"


class FakeEngine(BaseHTTPRequestHandler):
    reply = {"answer": "Santiago", "confidence": 0.9, "sources": ["https://example.org/chile"]}
    last_body = None

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"{}")

    def do_POST(self):
        length = int(self.headers.get("content-length", 0))
        FakeEngine.last_body = json.loads(self.rfile.read(length) or b"{}")
        body = json.dumps(self.reply).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body)


class AppContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), FakeEngine)
        cls.url = f"http://127.0.0.1:{cls.server.server_port}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        self.out = tempfile.mkdtemp()
        self.bundle = app.BUNDLE_PATH
        FakeEngine.last_body = None
        os.environ["WEBSCOUT_ENGINE_URL"] = self.url
        os.environ["WEBSCOUT_ENGINE_WAIT"] = "0.3"

    def tearDown(self):
        app.BUNDLE_PATH = self.bundle

    def run_app(self, *argv):
        self.assertEqual(app.main(list(argv)), 0)

    def read(self, name):
        with open(os.path.join(self.out, name), encoding="utf-8") as handle:
            return json.load(handle)

    # ---- the Match 4 contract -------------------------------------------------------------

    def test_writes_exactly_the_two_required_fields_to_the_named_file(self):
        self.run_app("--find-id", "find_03", "--query", QUESTION, "--output-dir", self.out)
        self.assertEqual(os.listdir(self.out), ["find_03_output.json"])
        data = self.read("find_03_output.json")
        self.assertEqual(data, {"answer": "Santiago", "source_urls": ["https://example.org/chile"]})

    def test_the_file_name_cannot_leave_the_output_folder(self):
        self.run_app("--find-id", "../escape", "--query", QUESTION, "--output-dir", self.out)
        names = os.listdir(self.out)
        self.assertEqual(len(names), 1)
        self.assertTrue(names[0].endswith("_output.json"))
        self.assertNotIn("/", names[0])
        self.assertNotIn("\\", names[0])

    def test_a_not_found_answer_is_an_empty_string_and_an_empty_list(self):
        FakeEngine.reply = {"answer": "", "confidence": 0.7, "sources": ["https://example.org/x"]}
        try:
            self.run_app("--find-id", "find_04", "--query", "Unknown?", "--output-dir", self.out)
        finally:
            FakeEngine.reply = {"answer": "Santiago", "confidence": 0.9, "sources": ["https://example.org/chile"]}
        self.assertEqual(self.read("find_04_output.json"), {"answer": "", "source_urls": []})

    def test_repeated_source_urls_are_listed_once(self):
        FakeEngine.reply = {"answer": "x", "sources": ["https://a.example/1", "https://a.example/1", "https://b.example/2"]}
        try:
            self.run_app("--find-id", "find_05", "--query", QUESTION, "--output-dir", self.out)
        finally:
            FakeEngine.reply = {"answer": "Santiago", "confidence": 0.9, "sources": ["https://example.org/chile"]}
        self.assertEqual(self.read("find_05_output.json")["source_urls"], ["https://a.example/1", "https://b.example/2"])

    # ---- the question can arrive in ways the organizers did not document ---------------

    def test_the_question_is_found_under_several_flag_names(self):
        for flag in ("--query", "--question", "--find", "--request", "--task", "--prompt"):
            FakeEngine.last_body = None
            self.run_app("--find-id", "f1", flag, QUESTION, "--output-dir", self.out)
            self.assertEqual(FakeEngine.last_body["question"], QUESTION, flag)

    def test_the_question_is_guessed_from_an_unknown_flag(self):
        self.run_app("--find-id", "f2", "--mystery-flag", QUESTION, "--timeout", "30", "--output-dir", self.out)
        self.assertEqual(FakeEngine.last_body["question"], QUESTION)

    def test_the_question_may_be_a_plain_argument(self):
        self.run_app("--find-id", "f3", QUESTION, "--output-dir", self.out)
        self.assertEqual(FakeEngine.last_body["question"], QUESTION)

    def test_a_url_in_the_question_becomes_the_start_page_and_leaves_the_question(self):
        self.run_app(
            "--find-id", "f4", "--query", "Find the price on https://shop.example.org/item, please", "--output-dir", self.out
        )
        self.assertEqual(FakeEngine.last_body["url"], "https://shop.example.org/item")
        self.assertNotIn("http", FakeEngine.last_body["question"])
        self.assertIn("price", FakeEngine.last_body["question"])

    def test_a_url_flag_is_the_start_page(self):
        self.run_app("--find-id", "f5", "--query", QUESTION, "--url", "https://example.org/start", "--output-dir", self.out)
        self.assertEqual(FakeEngine.last_body["url"], "https://example.org/start")

    # ---- it never fails ------------------------------------------------------------------

    def test_unknown_arguments_are_ignored(self):
        self.run_app("--find-id", "q02", "--query", "x y", "--whatever", "1", "--output-dir", self.out)
        self.assertTrue(os.path.exists(os.path.join(self.out, "q02_output.json")))

    def test_engine_down_still_writes_a_valid_empty_file(self):
        os.environ["WEBSCOUT_ENGINE_URL"] = "http://127.0.0.1:1"
        app.BUNDLE_PATH = os.path.join(self.out, "missing.mjs")
        self.run_app("--find-id", "find_06", "--query", QUESTION, "--output-dir", self.out)
        self.assertEqual(self.read("find_06_output.json"), {"answer": "", "source_urls": []})

    def test_a_missing_question_still_writes_a_file(self):
        self.run_app("--find-id", "q05", "--output-dir", self.out)
        self.assertEqual(self.read("q05_output.json"), {"answer": "", "source_urls": []})

    def test_garbage_arguments_do_not_crash(self):
        self.run_app("--%%%", "\x00", "--output-dir", self.out)

    def test_index_is_a_no_op(self):
        self.run_app("--index", "/app/corpus")
        self.assertEqual(os.listdir(self.out), [])

    def test_batch_input_writes_one_file_per_task(self):
        tasks = os.path.join(self.out, "tasks.json")
        with open(tasks, "w", encoding="utf-8") as handle:
            json.dump([{"find_id": "find_01", "query": "one two"}, {"id": "find_02", "query": "three four"}], handle)
        self.run_app("--input", tasks, "--output-dir", self.out)
        self.assertEqual(self.read("find_01_output.json")["answer"], "Santiago")
        self.assertTrue(os.path.exists(os.path.join(self.out, "find_02_output.json")))

    # ---- the contract file ---------------------------------------------------------------

    def test_contract_file_controls_field_names(self):
        contract = app.load_contract()
        contract["fields"] = {"answer": "text", "urls": "files", "confidence": "score"}
        result = app.build_result(contract, {"answer": "x", "sources": ["u"], "confidence": 2})
        self.assertEqual(result, {"text": "x", "files": ["u"], "score": 1.0})

    def test_the_shipped_contract_file_matches_match_4(self):
        contract = app.load_contract()
        self.assertEqual(contract["fields"]["answer"], "answer")
        self.assertEqual(contract["fields"]["urls"], "source_urls")
        self.assertIsNone(contract["fields"]["confidence"])
        self.assertEqual(contract["outputDir"], "/app/output")
        self.assertEqual(contract["outputFile"], "{id}_output.json")

    def test_broken_contract_file_falls_back_to_defaults(self):
        path = os.path.join(self.out, "bad.json")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("{not json")
        self.assertEqual(app.load_contract(path)["fields"]["answer"], "answer")


if __name__ == "__main__":
    unittest.main()
