"""Test helpers: run a simulator in a thread and send it requests."""

from __future__ import annotations

import base64
import http.client
import json
import sys
import tempfile
import unittest
from pathlib import Path

MOCKS = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).resolve().parent / "fixtures"
if str(MOCKS) not in sys.path:
    sys.path.insert(0, str(MOCKS))

from servers import common  # noqa: E402


class Reply:
    def __init__(self, status: int, headers: dict[str, str], body: bytes):
        self.status = status
        self.headers = headers
        self.body = body

    def header(self, name: str) -> str | None:
        return self.headers.get(name.lower())

    @property
    def text(self) -> str:
        return self.body.decode("utf-8")

    def json(self):
        return json.loads(self.body)


class Client:
    def __init__(self, server: common.Server):
        self.host, self.port = server.server_address[:2]

    def request(self, method: str, path: str, body=None, headers: dict | None = None) -> Reply:
        headers = dict(headers or {})
        if isinstance(body, (dict, list)):
            body = json.dumps(body)
            headers.setdefault("Content-Type", "application/json")
        if isinstance(body, str):
            body = body.encode("utf-8")
        conn = http.client.HTTPConnection(self.host, self.port, timeout=30)
        try:
            conn.request(method, path, body=body, headers=headers)
            resp = conn.getresponse()
            return Reply(resp.status, {k.lower(): v for k, v in resp.getheaders()}, resp.read())
        finally:
            conn.close()

    def get(self, path: str, headers: dict | None = None) -> Reply:
        return self.request("GET", path, headers=headers)

    def post(self, path: str, body=None, headers: dict | None = None) -> Reply:
        return self.request("POST", path, body=body, headers=headers)


def basic(user: str, password: str) -> str:
    return "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()


class ServerTest(unittest.TestCase):
    """Starts one simulator for the test class. Subclasses define make_app()."""

    @classmethod
    def make_app(cls) -> common.App:
        raise NotImplementedError

    @classmethod
    def setUpClass(cls):
        cls.app = cls.make_app()
        cls.app.quiet = True
        cls.server = common.Server(cls.app).start_background()
        cls.client = Client(cls.server)

    @classmethod
    def tearDownClass(cls):
        cls.server.stop()


def temp_dir(test: unittest.TestCase) -> Path:
    handle = tempfile.TemporaryDirectory()
    test.addCleanup(handle.cleanup)
    return Path(handle.name)


def write_jsonl(path: Path, records) -> None:
    with open(path, "w", encoding="utf-8") as out:
        for record in records:
            out.write(json.dumps(record, ensure_ascii=False) + "\n")
