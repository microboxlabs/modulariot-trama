"""ModularIoT integration events simulator: the intake endpoint, a log of received events and a live page.

Matching follows IntegrationEventIntakeService in quarkus-srv/miot-integrations. The simulator
records the jobs it would enqueue; nothing is dispatched.
"""

from __future__ import annotations

import json
import os
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path

from . import common

HERE = Path(__file__).resolve().parent
INTAKE = re.compile(r"^/api/v1/orgs/([^/]+)/integrations/events/?$")
MAX_DEDUPE_KEY = 640
JSON = "application/json;charset=UTF-8"


def blank(text) -> bool:
    return text is None or str(text).strip() == ""


def java_text(value) -> str:
    """String.valueOf of the value Jackson would have built from this JSON."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float):
        if value == int(value) and abs(value) < 1e7:
            return f"{value:.1f}"
        return repr(value).replace("e+", "E").replace("e", "E")
    if isinstance(value, dict):
        return "{" + ", ".join(f"{k}={java_text(v)}" for k, v in value.items()) + "}"
    if isinstance(value, list):
        return "[" + ", ".join(java_text(v) for v in value) + "]"
    return str(value)


def resolve(path: str, context):
    segments = path.split(".")
    while segments and segments[-1] == "":
        segments.pop()
    current = context
    for segment in segments:
        if not isinstance(current, dict):
            return None
        current = current.get(segment)
        if current is None:
            return None
    return current


def equal_as_text(expected, actual) -> bool:
    if expected is None or actual is None:
        return expected is None and actual is None
    return java_text(expected).casefold() == java_text(actual).casefold()


class Binding:
    def __init__(self, spec: dict, number: int):
        if not isinstance(spec, dict) or blank(spec.get("id")) or blank(spec.get("eventType")):
            raise common.DataError(f"binding {number}: needs an id and an eventType")
        self.id = str(spec["id"])
        self.name = str(spec.get("name") or self.id)
        self.event_type = str(spec["eventType"])
        self.scope_kind = spec.get("scopeKind")
        self.scope_key = spec.get("scopeKey")
        self.match_condition = spec.get("matchCondition") or {}
        self.enabled = spec.get("enabled", True) is not False
        self.org = spec.get("org")
        if not isinstance(self.match_condition, dict):
            raise common.DataError(f"binding {number}: matchCondition must be an object")

    def matches(self, org: str, event_type: str, scope_kind, scope_key, context: dict) -> bool:
        if not self.enabled or self.event_type != event_type:
            return False
        if self.org is not None and self.org != org:
            return False
        if not blank(self.scope_kind) and (self.scope_kind != scope_kind or self.scope_key != scope_key):
            return False
        return all(equal_as_text(expected, resolve(path, context))
                   for path, expected in self.match_condition.items())

    def dedupe_key(self, scope_kind, scope_key, event_key) -> str:
        key = event_key if not blank(event_key) else f"{java_text(scope_kind)}:{java_text(scope_key)}"
        return f"evt:{self.id}:{key}"[:MAX_DEDUPE_KEY]


def load_bindings(path: Path) -> list[Binding]:
    data = common.read_json(path)
    specs = data.get("bindings") if isinstance(data, dict) else data
    if not isinstance(specs, list):
        raise common.DataError(f"{path}: expected a list of bindings or {{\"bindings\": [...]}}")
    return [Binding(spec, number) for number, spec in enumerate(specs, 1)]


class BadEntity(ValueError):
    pass


def text_field(body: dict, name: str):
    value = body.get(name)
    if value is None or isinstance(value, str):
        return value
    if isinstance(value, (bool, int, float)):
        return java_text(value)
    raise BadEntity(name)


class EventsApp(common.App):
    def __init__(self, state_dir=None, bindings_path=None, token: str = "demo-m2m"):
        self.token = token
        self.bindings_path = Path(bindings_path or HERE / "bindings.json")
        self.bindings = load_bindings(self.bindings_path)
        self.bindings_mtime = self.mtime()
        self.log_path = Path(state_dir) / "eventos.jsonl" if state_dir else None
        self.lock = threading.Lock()
        self.events: list[dict] = []
        self.seen: set[tuple[str, str]] = set()
        if self.log_path is not None:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            for event in common.read_jsonl(self.log_path):
                self.remember(event)
        self.page = (HERE / "events.html").read_bytes()

    def mtime(self):
        try:
            return os.stat(self.bindings_path).st_mtime_ns
        except OSError:
            return None

    def current_bindings(self) -> list[Binding]:
        mtime = self.mtime()
        if mtime != self.bindings_mtime:
            try:
                self.bindings = load_bindings(self.bindings_path)
                self.log(f"reloaded {self.bindings_path}")
            except (OSError, common.DataError) as exc:
                self.log(f"kept the previous bindings: {exc}")
            self.bindings_mtime = mtime
        return self.bindings

    def remember(self, event: dict) -> None:
        self.events.append(event)
        for match in event.get("bindings", []):
            self.seen.add((event.get("org"), match.get("dedupeKey")))

    def handle(self, req: common.Request) -> common.Response:
        path = req.path
        if path == "/" and req.method in ("GET", "HEAD"):
            return common.Response(200, self.page, "text/html; charset=utf-8", [("Cache-Control", "no-store")])
        if path == "/_events":
            if req.method == "GET":
                with self.lock:
                    return common.json_response(200, self.events, [("Cache-Control", "no-store")])
            if req.method == "DELETE":
                with self.lock:
                    self.events.clear()
                    self.seen.clear()
                    if self.log_path is not None:
                        self.log_path.write_text("")
                return common.Response(204)
            return common.Response(405, b"", None, [("Allow", "GET, DELETE")])
        match = INTAKE.match(path)
        if match is None:
            return common.Response(404)
        if req.method != "POST":
            return common.Response(405, b"", None, [("Allow", "POST, OPTIONS")])
        return self.intake(req, match.group(1))

    def intake(self, req: common.Request, org: str) -> common.Response:
        scheme, _, token = (req.header("Authorization") or "").partition(" ")
        if scheme.lower() != "bearer" or token.strip() != self.token:
            return common.Response(401, b"", None, [("WWW-Authenticate", "Bearer")])
        mimetype = (req.header("Content-Type") or "").split(";")[0].strip().lower()
        if mimetype != "application/json":
            return common.Response(415)
        try:
            body = json.loads(req.body) if req.body.strip() else None
            if body is not None and not isinstance(body, dict):
                raise BadEntity("body")
            event_type = scope_kind = scope_key = event_key = None
            context = None
            if body is not None:
                event_type, scope_kind, scope_key, event_key = (
                    text_field(body, name) for name in ("eventType", "scopeKind", "scopeKey", "eventKey"))
                context = body.get("context")
                if context is not None and not isinstance(context, dict):
                    raise BadEntity("context")
        except (ValueError, UnicodeDecodeError):
            return common.Response(400)
        if blank(event_type):
            return common.json_response(400, {"error": "eventType is required"})
        context = context or {}
        with self.lock:
            matched = [b for b in self.current_bindings()
                       if b.matches(org, event_type.strip(), scope_kind, scope_key, context)]
            results = []
            for binding in matched:
                key = binding.dedupe_key(scope_kind, scope_key, event_key)
                new = (org, key) not in self.seen
                self.seen.add((org, key))
                results.append({"id": binding.id, "name": binding.name, "dedupeKey": key, "new": new,
                                "jobId": str(uuid.uuid4()) if new else None})
            job_ids = [r["jobId"] for r in results if r["new"]]
            event = {
                "receivedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                "org": org, "eventType": event_type, "scopeKind": scope_kind, "scopeKey": scope_key,
                "eventKey": event_key, "context": context, "status": 202 if job_ids else 204,
                "jobIds": job_ids, "bindings": results,
            }
            self.events.append(event)
            if self.log_path is not None:
                with open(self.log_path, "a", encoding="utf-8") as handle:
                    handle.write(json.dumps(event, ensure_ascii=False) + "\n")
        if not job_ids:
            return common.Response(204)
        return common.json_response(202, {"jobIds": job_ids})


def add_arguments(parser) -> None:
    parser.add_argument("--state", help="folder for eventos.jsonl (default: keep events in memory only)")
    parser.add_argument("--bindings", help="bindings file (default: servers/bindings.json)")


def build(args) -> EventsApp:
    return EventsApp(args.state, args.bindings)


if __name__ == "__main__":
    common.main("events", 18084, build, add_arguments)
