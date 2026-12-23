"""SDK tests against a small fake of the API (no app needed): python -m unittest discover -s tests"""
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import camou_manager  # noqa: E402
from camou_manager import ApiError, CamouManager, discover  # noqa: E402

TOKEN = "t0k"
SEEN = []


class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def answer(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def handle_any(self, method):
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n)) if n else None
        SEEN.append((method, self.path, body))
        if self.headers.get("Authorization") != "Bearer " + TOKEN:
            return self.answer(401, {"error": {"code": "unauthorized", "message": "a valid API token is required"}})
        if self.path.split("?")[0] == "/api/v1/profiles" and method == "GET":
            return self.answer(200, {"total": 2, "items": [{"id": "a", "name": "Shop 1"}, {"id": "b", "name": "Shop 10"}]})
        if self.path == "/api/v1/profiles" and method == "POST":
            return self.answer(200, {"items": [dict(body, id="new")]})
        if self.path == "/api/v1/profiles/a/start":
            return self.answer(200, {"started": True, "profile": {"id": "a"}, "automation": {
                "playwright": {"wsEndpoint": "ws://127.0.0.1:1/x", "browserType": "firefox", "version": "1.62.1"}, "cdp": None}})
        if self.path == "/api/v1/proxies/check":
            return self.answer(200, {"total": 1, "alive": 1, "items": [{"id": "x1", "check": {"ok": True, "udp": True, "udpIp": "203.0.113.9"}}]})
        if self.path.startswith("/api/v1/recipes/") and self.path.endswith("/run"):
            return self.answer(200, {"id": "r1", "state": "running"})
        if self.path == "/api/v1/agent/handoff":
            return self.answer(200, {"questions": [{"id": "q1", "chatId": "c1", "text": "Which plan?", "choices": ["Pro"]}], "holds": [], "driving": {}})
        if self.path.startswith("/api/v1/agent/questions/"):
            return self.answer(200, {"answered": self.path.split("/")[5]})
        if self.path == "/api/v1/profiles/a/take-control":
            return self.answer(200, {"id": "h1", "profileId": "a", "by": "user", "chats": [], "waiting": False})
        if self.path == "/api/v1/profiles/a/return-control":
            return self.answer(200, {"returned": "a", "holdId": "h1"})
        if self.path.split("?")[0] == "/api/v1/runs/r1":
            polls = sum(1 for m, p, _ in SEEN if p.startswith("/api/v1/runs/r1"))
            return self.answer(200, {"id": "r1", "state": "running" if polls < 2 else "done", "ok": 1})
        return self.answer(404, {"error": {"code": "not_found", "message": "no profile x"}})

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")


class SdkTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.url = "http://127.0.0.1:{}".format(cls.server.server_port)

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        SEEN.clear()
        for k in ("CAMOU_API_URL", "CAMOU_API_TOKEN", "CAMOU_MANAGER_DATA"):
            os.environ.pop(k, None)

    def test_discovers_the_app_from_api_json(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d, "api.json").write_text(json.dumps({"url": self.url + "/", "token": TOKEN}))
            os.environ["CAMOU_MANAGER_DATA"] = d
            self.assertEqual(discover(), (self.url, TOKEN))
            self.assertEqual(len(CamouManager().profiles()), 2)

    def test_environment_wins(self):
        os.environ["CAMOU_API_URL"], os.environ["CAMOU_API_TOKEN"] = self.url, TOKEN
        self.assertEqual(discover(), (self.url, TOKEN))

    def test_filters_and_find(self):
        cm = CamouManager(self.url, TOKEN)
        self.assertEqual(cm.find("Shop 1")["id"], "a")
        self.assertIsNone(cm.find("Shop"))
        self.assertIn("search=Shop", SEEN[-1][1])
        cm.profiles(group="Facebook", running=True)
        self.assertIn("group=Facebook", SEEN[-1][1])
        self.assertIn("running=true", SEEN[-1][1])
        self.assertNotIn("trash", SEEN[-1][1])

    def test_create_sends_settings_flat(self):
        cm = CamouManager(self.url, TOKEN)
        p = cm.create_profile(name="X", engine="camoucat", proxy="socks5://u:p@h:1")
        self.assertEqual(p["id"], "new")
        self.assertEqual(SEEN[-1][2], {"name": "X", "engine": "camoucat", "proxy": "socks5://u:p@h:1", "count": 1})

    def test_errors_carry_code_and_status(self):
        with self.assertRaises(ApiError) as e:
            CamouManager(self.url, TOKEN).profile("x")
        self.assertEqual((e.exception.status, e.exception.code), (404, "not_found"))
        with self.assertRaises(ApiError) as e:
            CamouManager(self.url, "wrong").status()
        self.assertEqual(e.exception.code, "unauthorized")
        with self.assertRaises(ApiError) as e:
            CamouManager("http://127.0.0.1:9", TOKEN, timeout=3).status()
        self.assertEqual(e.exception.code, "unreachable")

    def test_connect_uses_the_engines_browser_type(self):
        real = camou_manager._check_version
        self.addCleanup(setattr, camou_manager, "_check_version", real)
        calls = []

        class Browser:
            contexts = ["ctx"]

        class BrowserType:
            def connect(self, ws):
                calls.append(ws)
                return Browser()

        class PW:
            firefox = BrowserType()

        camou_manager._check_version = lambda v: None
        browser, ctx = CamouManager(self.url, TOKEN).connect(PW(), "a", headless=True)
        self.assertEqual((calls, ctx), (["ws://127.0.0.1:1/x"], "ctx"))
        self.assertEqual(SEEN[-1][2], {"headless": True, "remoteDebugging": False})

    def test_version_mismatch_is_explained(self):
        try:
            from importlib.metadata import version

            version("playwright")
        except Exception:
            self.skipTest("playwright is not installed here")
        with self.assertRaises(camou_manager.ApiError) as e:
            camou_manager._check_version("0.1.0")
        self.assertIn('playwright==0.1.*', str(e.exception))


    def test_check_proxies_posts_the_ids(self):
        cm = CamouManager(url=self.url, token=TOKEN)
        r = cm.check_proxies(["x1"])
        self.assertEqual(SEEN[-1], ("POST", "/api/v1/proxies/check", {"ids": ["x1"], "lookup": True}))
        self.assertEqual((r["items"][0]["check"]["udp"], r["items"][0]["check"]["udpIp"]), (True, "203.0.113.9"))

    def test_run_recipe_waits_for_the_end(self):
        cm = CamouManager(self.url, TOKEN)
        run = cm.run_recipe("Đăng nhập", profiles=["Shop 1"], vars={"email": "a@b"}, data_table="Tài khoản", keep_open=True, poll=1)
        self.assertEqual(run["state"], "done")
        method, path, body = SEEN[0]
        self.assertEqual(path, "/api/v1/recipes/%C4%90%C4%83ng%20nh%E1%BA%ADp/run")
        self.assertEqual(body, {"profiles": ["Shop 1"], "groups": [], "tags": [], "vars": {"email": "a@b"}, "dataTable": "Tài khoản", "keepOpen": True})
        self.assertEqual([p for _, p, _ in SEEN[1:]], ["/api/v1/runs/r1?wait=1", "/api/v1/runs/r1?wait=1"])

    def test_agent_questions_and_control(self):
        cm = CamouManager(self.url, TOKEN)
        self.assertEqual(cm.agent_handoff()["questions"][0]["text"], "Which plan?")
        self.assertEqual(cm.answer_question("q1", "Pro"), {"answered": "q1"})
        self.assertEqual(SEEN[-1], ("POST", "/api/v1/agent/questions/q1/answer", {"answer": "Pro"}))
        cm.dismiss_question("q1")
        self.assertEqual(SEEN[-1][2], {"dismiss": True})
        self.assertEqual(cm.take_control("a", reason="captcha")["id"], "h1")
        self.assertEqual(SEEN[-1], ("POST", "/api/v1/profiles/a/take-control", {"reason": "captcha"}))
        self.assertEqual(cm.return_control("a", note="logged in"), {"returned": "a", "holdId": "h1"})
        self.assertEqual(SEEN[-1][2], {"note": "logged in"})


if __name__ == "__main__":
    unittest.main()
