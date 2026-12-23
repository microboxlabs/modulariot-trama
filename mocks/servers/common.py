"""HTTP plumbing shared by the simulators: requests, responses, data files, sorting."""

from __future__ import annotations

import argparse
import gzip
import json
import sys
import threading
import time
import traceback
from collections import OrderedDict
from datetime import date, datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlsplit


class Request:
    def __init__(self, method: str, target: str, headers, body: bytes):
        parts = urlsplit(target)
        self.method = method
        self.target = target
        self.raw_path = parts.path
        self.path = unquote(parts.path)
        self.query_string = parts.query
        self.query = parse_qsl(parts.query, keep_blank_values=True)
        self.headers = headers
        self.body = body

    def header(self, name: str, default: str | None = None) -> str | None:
        return self.headers.get(name, default)

    def arg(self, name: str, default: str | None = None) -> str | None:
        for key, value in self.query:
            if key == name:
                return value
        return default

    def json(self):
        return json.loads(self.body.decode("utf-8"))

    def form(self) -> dict[str, str]:
        return dict(parse_qsl(self.body.decode("utf-8"), keep_blank_values=True))

    @property
    def host(self) -> str:
        return self.headers.get("Host") or "127.0.0.1"

    @property
    def base_url(self) -> str:
        return f"http://{self.host}"


class Response:
    def __init__(self, status: int, body: bytes | str = b"", content_type: str | None = None,
                 headers: list[tuple[str, str]] | None = None):
        self.status = status
        self.body = body.encode("utf-8") if isinstance(body, str) else body
        self.headers = list(headers or [])
        if content_type:
            self.headers.insert(0, ("Content-Type", content_type))


def dumps(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def json_response(status: int, obj, headers=None,
                  content_type: str = "application/json;charset=UTF-8") -> Response:
    return Response(status, dumps(obj), content_type, headers)


class App:
    """A simulator. Subclasses implement handle()."""

    server_header = "simulator"
    compress = True
    quiet = False

    def handle(self, req: Request) -> Response:
        raise NotImplementedError

    def internal_error(self, req: Request) -> Response:
        return Response(500, "Internal Server Error", "text/plain; charset=utf-8")

    def log(self, line: str) -> None:
        if not self.quiet:
            stamp = datetime.now().strftime("%H:%M:%S")
            sys.stderr.write(f"{stamp} {line}\n")
            sys.stderr.flush()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 300

    def version_string(self) -> str:
        return self.server.app.server_header

    def log_message(self, format, *args):
        pass

    def _read_body(self) -> bytes:
        if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
            chunks = []
            while True:
                size = int(self.rfile.readline().split(b";")[0].strip() or b"0", 16)
                if size == 0:
                    while self.rfile.readline() not in (b"\r\n", b"\n", b""):
                        pass
                    return b"".join(chunks)
                chunks.append(self.rfile.read(size))
                self.rfile.readline()
        length = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(length) if length > 0 else b""

    def _dispatch(self):
        app: App = self.server.app
        started = time.perf_counter()
        req = Request(self.command, self.path, self.headers, self._read_body())
        try:
            resp = app.handle(req)
        except Exception:
            traceback.print_exc()
            resp = app.internal_error(req)
        body = resp.body
        headers = resp.headers
        accept = (self.headers.get("Accept-Encoding") or "").lower()
        if app.compress and "gzip" in accept and len(body) > 1024:
            body = gzip.compress(body, compresslevel=1)
            headers = headers + [("Content-Encoding", "gzip"), ("Vary", "Accept-Encoding")]
        try:
            self.send_response(resp.status)
            for name, value in headers:
                self.send_header(name, value)
            if resp.status not in (204, 304):
                self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD" and resp.status not in (204, 304):
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        elapsed = (time.perf_counter() - started) * 1000
        app.log(f"{self.command} {self.path} {resp.status} {len(body)}B {elapsed:.0f}ms")

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = do_OPTIONS = _dispatch


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, app: App, host: str = "127.0.0.1", port: int = 0):
        self.app = app
        super().__init__((host, port), Handler)

    @property
    def url(self) -> str:
        host, port = self.server_address[:2]
        return f"http://{host}:{port}"

    def start_background(self) -> "Server":
        threading.Thread(target=self.serve_forever, daemon=True).start()
        return self

    def stop(self) -> None:
        self.shutdown()
        self.server_close()


def main(name: str, default_port: int, build_app, add_arguments=None, argv=None) -> None:
    """Command line entry: parse options, load the data, serve until interrupted."""
    parser = argparse.ArgumentParser(prog=f"python3 -m servers.{name}")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=default_port)
    parser.add_argument("--quiet", action="store_true", help="do not log requests")
    if add_arguments:
        add_arguments(parser)
    args = parser.parse_args(argv)
    started = time.perf_counter()
    app = build_app(args)
    app.quiet = args.quiet
    server = Server(app, args.host, args.port)
    sys.stderr.write(f"{name}: listening on {server.url} "
                     f"(loaded in {time.perf_counter() - started:.1f}s)\n")
    sys.stderr.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


class DataError(Exception):
    pass


def read_json(path: Path):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except json.JSONDecodeError as exc:
        raise DataError(f"{path}: invalid JSON: {exc}") from None


def read_jsonl(path: Path) -> list[dict]:
    records = []
    if not path.exists():
        return records
    with open(path, encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            line = line.strip()
            if not line:
                continue
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError as exc:
                raise DataError(f"{path}:{number}: invalid JSON: {exc}") from None
    return records


class Interner:
    """Shares equal values so large datasets with repeated codes use less memory."""

    def __init__(self):
        self._values: dict = {}

    def __call__(self, value):
        if value is None:
            return None
        return self._values.setdefault((type(value), value), value)


def parse_date(text) -> date:
    if isinstance(text, datetime):
        return text.date()
    text = str(text)
    return date.fromisoformat(text[:10])


def parse_datetime(text) -> datetime:
    """An aware UTC datetime from ISO text; text without an offset is read as UTC."""
    if isinstance(text, datetime):
        value = text
    else:
        text = str(text).strip()
        if len(text) == 10:
            text += "T00:00:00"
        value = datetime.fromisoformat(text)
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def sort_rows(indices: list[int], rows, keys) -> None:
    """Sorts row indices in place. keys: (getter(row) -> value or None, descending, nulls_first)."""
    for getter, descending, nulls_first in reversed(keys):
        null_flag = 0 if nulls_first != descending else 2

        def key(i, getter=getter, null_flag=null_flag):
            value = getter(rows[i])
            return (null_flag, 0) if value is None else (1, value)

        indices.sort(key=key, reverse=descending)


class LruCache:
    def __init__(self, size: int = 64):
        self.size = size
        self._items: OrderedDict = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key):
        with self._lock:
            if key in self._items:
                self._items.move_to_end(key)
                return self._items[key]
            return None

    def put(self, key, value) -> None:
        with self._lock:
            self._items[key] = value
            self._items.move_to_end(key)
            while len(self._items) > self.size:
                self._items.popitem(last=False)
