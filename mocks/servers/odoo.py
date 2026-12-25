"""Odoo external API simulator: JSON-RPC on /jsonrpc and JSON-2 on /json/2/<model>/<method>."""

from __future__ import annotations

import inspect
import json
import re
from datetime import date
from pathlib import Path

from . import common
from .odoo_domain import NUMERIC, RELATIONAL, DomainError, Evaluator, to_datetime

MAXINT = 2**31 - 1
HTML = "text/html; charset=utf-8"
JSON = "application/json; charset=utf-8"
NOT_FOUND_PAGE = ("<!doctype html>\n<html lang=en>\n<title>404 Not Found</title>\n<h1>Not Found</h1>\n"
                  "<p>The requested URL was not found on the server. If you entered the URL manually please "
                  "check your spelling and try again.</p>\n")
NO_DATABASE_PAGE = ("<!DOCTYPE html>\n<title>404 Not Found</title>\n<h1>Not Found</h1>\n"
                    "<p>No database is selected and the requested URL was not found in the server-wide "
                    "controllers.</p>\n<p>Please verify the hostname, <a href=/web/login>login</a> and try "
                    "again.</p>\n\n<!-- Alternatively, use the X-Odoo-Database header. -->\n")
UNSUPPORTED_PAGE = ("<!doctype html>\n<html lang=en>\n<title>415 Unsupported Media Type</title>\n"
                    "<h1>Unsupported Media Type</h1>\n<p>The server does not support the media type "
                    "transmitted in the request.</p>\n")
ORDER_RE = re.compile(r'^(\s*(?P<term>((?P<field>[a-z0-9_]+|"[a-z0-9_]+")(\.(?P<property>[a-z0-9_]+))?'
                      r'(:(?P<func>[a-z_]+))?))(\s+(?P<direction>desc|asc))?'
                      r'(\s+(?P<nulls>nulls first|nulls last))?\s*(,|$))+(?<!,)$', re.IGNORECASE)
BEARER_RE = re.compile(r"^bearer\s+(.+)$", re.IGNORECASE)
WRITE_METHODS = {"create", "write", "unlink", "copy", "toggle_active", "action_archive", "action_unarchive"}
MODEL_METHODS = {"search", "search_count", "search_read", "fields_get"}
RECORD_METHODS = {"read"}


class OdooError(Exception):
    def __init__(self, name: str, message: str, status: int = 500, arguments=None):
        super().__init__(message)
        self.name = name
        self.message = message
        self.status = status
        self.arguments = [message] if arguments is None else arguments


def werkzeug_error(status: int, name: str, message: str) -> OdooError:
    return OdooError(f"werkzeug.exceptions.{name}", message, status, [message, status])


def user_error(message: str) -> OdooError:
    return OdooError("odoo.exceptions.UserError", message, 422)


def python_error(kind: str, message: str) -> OdooError:
    return OdooError(f"builtins.{kind}", message, 500)


def access_denied() -> OdooError:
    return OdooError("odoo.exceptions.AccessDenied", "Access Denied", 403)


class Field:
    def __init__(self, model: str, name: str, spec: dict, index: int):
        self.model = model
        self.name = name
        self.spec = spec
        self.type = spec.get("type", "char")
        self.index = index
        self.string = spec.get("string") or name.replace("_", " ").title()
        self.relation = spec.get("relation")
        self.relation_field = spec.get("relation_field")
        self.store = spec.get("store", self.type != "one2many" and name != "display_name")

    def parse(self, value, intern):
        if value is None or (value is False and self.type != "boolean"):
            return None
        kind = self.type
        if kind == "many2one":
            return int(value[0] if isinstance(value, list) else value)
        if kind in ("one2many", "many2many"):
            return tuple(int(v) for v in value)
        if kind == "integer":
            return int(value)
        if kind in ("float", "monetary"):
            return float(value)
        if kind == "boolean":
            return bool(value)
        if kind == "date":
            return date.fromisoformat(str(value)[:10])
        if kind == "datetime":
            return to_datetime(value)
        return intern(str(value))

    def reader(self, registry, load):
        """A function row -> value as Odoo's read() returns it."""
        i = self.index
        kind = self.type
        if kind == "many2one":
            target = registry.get(self.relation)
            if load == "_classic_read":
                return lambda row: False if row[i] is None else [row[i], target.display_name(row[i])]
            return lambda row: False if row[i] is None else row[i]
        if kind in ("one2many", "many2many"):
            target = registry.get(self.relation)
            active = target.active_index
            if active is None:
                return lambda row: list(row[i] or ())
            return lambda row: [rid for rid in row[i] or () if (r := target.row(rid)) is not None and r[active]]
        if kind == "integer":
            return lambda row: 0 if row[i] is None else (float(row[i]) if row[i] > MAXINT else row[i])
        if kind in ("float", "monetary"):
            return lambda row: 0.0 if row[i] is None else row[i]
        if kind == "boolean":
            return lambda row: bool(row[i])
        if kind == "date":
            return lambda row: False if row[i] is None else row[i].isoformat()
        if kind == "datetime":
            return lambda row: False if row[i] is None else row[i].strftime("%Y-%m-%d %H:%M:%S")
        return lambda row: False if row[i] is None else row[i]

    def sort_getter(self, registry):
        i = self.index
        if self.type == "many2one":
            target = registry.get(self.relation)
            return lambda row: None if row[i] is None else target.display_name(row[i])
        if self.type == "boolean":
            return lambda row: bool(row[i])
        if self.type in ("one2many", "many2many"):
            return lambda row: None
        return lambda row: row[i]


class Model:
    def __init__(self, name: str, spec: dict, records: list[dict], intern):
        self.name = name
        self.order = spec.get("order") or "id"
        declared = dict(spec.get("fields") or {})
        declared.setdefault("id", {"type": "integer", "string": "ID"})
        names = ["id"] + [n for n in declared if n != "id"]
        if "display_name" not in declared:
            declared["display_name"] = {"type": "char", "string": "Display Name"}
            names.insert(1, "display_name")
        self.fields = {n: Field(name, n, declared[n], i) for i, n in enumerate(names)}
        active = self.fields.get("active")
        self.active_index = active.index if active is not None and active.type == "boolean" else None
        fields = list(self.fields.values())
        rows = []
        for number, record in enumerate(records, 1):
            if not isinstance(record.get("id"), int):
                raise common.DataError(f"{name}.jsonl:{number}: every record needs an integer id")
            try:
                rows.append([f.parse(record.get(f.name), intern) for f in fields])
            except (TypeError, ValueError) as exc:
                raise common.DataError(f"{name}.jsonl:{number}: {exc}") from None
        rows.sort(key=lambda row: row[0])
        display = self.fields["display_name"].index
        named = self.fields.get("name")
        for row in rows:
            if row[display] is None:
                label = row[named.index] if named is not None else None
                row[display] = label if label is not None else f"{name},{row[0]}"
        self.rows = [tuple(row) for row in rows]
        self.by_id = {row[0]: i for i, row in enumerate(self.rows)}
        self.display_index = display

    def row(self, rid):
        i = self.by_id.get(rid)
        return None if i is None else self.rows[i]

    def items(self):
        return ((row[0], row) for row in self.rows)

    def display_name(self, rid) -> str:
        row = self.row(rid)
        return f"{self.name},{rid}" if row is None else row[self.display_index]


class Registry:
    def __init__(self, data_dir: Path):
        schema = common.read_json(data_dir / "schema.json")
        intern = common.Interner()
        self.models = {name: Model(name, spec or {}, common.read_jsonl(data_dir / f"{name}.jsonl"), intern)
                       for name, spec in (schema.get("models") or {}).items()}
        self.missing: dict[str, Model] = {}
        for model in self.models.values():
            for field in model.fields.values():
                if field.type == "one2many" and field.relation_field:
                    self.fill_one2many(model, field)

    def get(self, name: str) -> Model:
        model = self.models.get(name)
        if model is None:
            model = self.missing.setdefault(name, Model(name, {}, [], common.Interner()))
        return model

    def fill_one2many(self, model: Model, field: Field) -> None:
        if any(row[field.index] is not None for row in model.rows):
            return
        target = self.get(field.relation)
        inverse = target.fields.get(field.relation_field)
        if inverse is None:
            raise common.DataError(f"{model.name}.{field.name}: {field.relation} has no field "
                                   f"{field.relation_field}")
        children: dict[int, list[int]] = {}
        for rid, row in target.items():
            if row[inverse.index] is not None:
                children.setdefault(row[inverse.index], []).append(rid)
        i = field.index
        model.rows = [row[:i] + (tuple(children.get(row[0], ())),) + row[i + 1:] for row in model.rows]


class BaseModel:
    """The read methods of odoo.models.BaseModel, with the same signatures."""

    def __init__(self, app: "OdooApp", model: Model, ids: list[int], context: dict):
        self._app = app
        self._model = model
        self._ids = ids
        self._context = context

    def search(self, domain, offset=0, limit=None, order=None):
        indices = self._app.search(self._model, domain, offset, limit, order, self._context)
        return [self._model.rows[i][0] for i in indices]

    def search_count(self, domain, limit=None):
        _, indices = self._app.matching(self._model, domain, self._context)
        return min(len(indices), int(limit)) if limit else len(indices)

    def search_read(self, domain=None, fields=None, offset=0, limit=None, order=None, **read_kwargs):
        ids = self.search(domain or [], offset, limit, order)
        records = BaseModel(self._app, self._model, ids, self._context)
        return self._app.call_python(records.read, [fields], read_kwargs)

    def read(self, fields=None, load="_classic_read"):
        names = self._app.check_fields(self._model, fields)
        rows = [row for row in (self._model.row(rid) for rid in self._ids) if row is not None]
        readers = [(name, self._model.fields[name].reader(self._app.registry, load)) for name in names]
        return [{name: read(row) for name, read in readers} for row in rows]

    def fields_get(self, allfields=None, attributes=None):
        result = {}
        for name, field in self._model.fields.items():
            if allfields and name not in allfields:
                continue
            description = self._app.describe(field)
            if attributes is not None:
                description = {k: v for k, v in description.items() if k in attributes}
            result[name] = description
        return result


def jsonrpc(service, method, args):
    return service, method, args


def execute_kw(obj, method, args, kw=None):
    return obj, method, args, kw or {}


def execute(obj, method, *args):
    return obj, method, list(args), {}


def exp_login(db, login, password):
    return db, login, password


def exp_authenticate(db, login, password, user_agent_env):
    return db, login, password


class OdooApp(common.App):
    server_header = "Werkzeug/3.0.1 Python/3.12.3"

    def __init__(self, data_dir, version: str = "19.0", database: str = "demo",
                 login: str = "demo@example.com", api_key: str = "demo-secret"):
        self.registry = Registry(Path(data_dir))
        self.version_text = version
        self.version = float(version)
        self.database = database
        self.login = login
        self.api_key = api_key
        users = self.registry.models.get("res.users")
        login_field = users.fields.get("login") if users else None
        self.uid = 2
        if login_field is not None:
            self.uid = next((rid for rid, row in users.items() if row[login_field.index] == login), 2)
        self.cache = common.LruCache(64)

    def handle(self, req: common.Request) -> common.Response:
        path = req.path.rstrip("/") or "/"
        if path == "/jsonrpc":
            return self.jsonrpc(req)
        if path in ("/web/version", "/json/version"):
            major, minor = self.version_parts()
            return common.Response(200, common.dumps({"version_info": [major, minor, 0, "final", 0, ""],
                                                      "version": self.version_text}), JSON)
        if path.startswith("/json/2/") and self.version >= 19:
            parts = path[len("/json/2/"):].split("/")
            return self.json2(req, parts)
        return common.Response(404, NOT_FOUND_PAGE, HTML)

    def version_parts(self) -> tuple[int, int]:
        major, _, minor = self.version_text.partition(".")
        return int(major), int(minor or 0)

    # JSON-RPC

    def jsonrpc(self, req: common.Request) -> common.Response:
        request_id = None
        try:
            try:
                payload = json.loads(req.body or b"")
            except ValueError:
                raise werkzeug_error(400, "BadRequest", "Invalid JSON data") from None
            if not isinstance(payload, dict):
                raise werkzeug_error(400, "BadRequest", "Invalid JSON-RPC data")
            request_id = payload.get("id")
            params = payload.get("params") or {}
            service, method, args = self.call_python(jsonrpc, [], params if isinstance(params, dict) else {})
            result = self.dispatch_rpc(service, method, list(args or []))
        except OdooError as exc:
            return self.rpc_response(request_id, error=self.rpc_error(exc))
        return self.rpc_response(request_id, result=result)

    def rpc_response(self, request_id, result=None, error=None) -> common.Response:
        body = {"jsonrpc": "2.0", "id": request_id}
        if error is not None:
            body["error"] = error
        elif result is not None:
            body["result"] = result
        return common.Response(200, common.dumps(body), JSON)

    def rpc_error(self, exc: OdooError) -> dict:
        code = 0 if self.version >= 19 else 200
        message = "Odoo Server Error"
        if exc.name == "werkzeug.exceptions.NotFound":
            code, message = 404, "404: Not Found"
        return {"code": code, "message": message, "data": self.error_data(exc)}

    def error_data(self, exc: OdooError) -> dict:
        if exc.name == "odoo.exceptions.AccessDenied":
            debug = f"{exc.name}: {exc.message}\n"
        else:
            debug = f"Traceback (most recent call last):\n{exc.name}: {exc.message}\n"
        if self.version >= 19:
            return {"name": exc.name, "message": exc.message, "arguments": exc.arguments, "context": {},
                    "debug": debug}
        return {"name": exc.name, "debug": debug, "message": exc.message, "arguments": exc.arguments,
                "context": {}}

    def dispatch_rpc(self, service: str, method: str, args: list):
        if service == "common":
            if method == "version":
                major, minor = self.version_parts()
                return {"server_version": self.version_text,
                        "server_version_info": [major, minor, 0, "final", 0, ""],
                        "server_serie": self.version_text, "protocol_version": 1}
            if method in ("login", "authenticate"):
                function = exp_login if method == "login" else exp_authenticate
                db, login, password = self.call_python(function, args)
                self.check_database(db)
                return self.uid if (login == self.login and password == self.api_key) else False
            raise python_error("KeyError", f"'exp_{method}'")
        if service == "db":
            if method == "list":
                return [self.database]
            if method == "server_version":
                return self.version_text
            raise access_denied()
        if service == "object":
            if len(args) < 3:
                raise python_error("IndexError", "list index out of range")
            db, uid, password = args[0], args[1], args[2]
            self.check_database(db)
            if not isinstance(uid, int) or isinstance(uid, bool) or uid != self.uid or password != self.api_key:
                raise access_denied()
            if method == "execute_kw":
                model, name, positional, keywords = self.call_python(execute_kw, args[3:])
            elif method == "execute":
                model, name, positional, keywords = self.call_python(execute, args[3:])
            else:
                raise python_error("NameError", f"Method not available {method}")
            return self.call_kw(model, name, positional, keywords)
        raise python_error("KeyError", f"'{service}'")

    def check_database(self, db) -> None:
        if db != self.database:
            raise OdooError("psycopg2.OperationalError",
                            f'connection to server at "localhost" (127.0.0.1), port 5432 failed: FATAL:  '
                            f'database "{db}" does not exist\n')

    @staticmethod
    def call_python(function, args, kwargs=None):
        """Calls function, turning a wrong argument list into the TypeError Python raises."""
        try:
            inspect.signature(function).bind(*args, **(kwargs or {}))
        except TypeError:
            try:
                function(*args, **(kwargs or {}))
            except TypeError as exc:
                raise python_error("TypeError", str(exc)) from None
        return function(*args, **(kwargs or {}))

    def call_kw(self, model_name, method, args, kwargs):
        model = self.registry.models.get(model_name)
        if model is None:
            raise user_error(f"Object {model_name} doesn't exist")
        self.check_method(model_name, method)
        kwargs = dict(kwargs or {})
        context = kwargs.pop("context", None) or {}
        args = list(args or [])
        ids = []
        if method in RECORD_METHODS:
            if not args:
                raise python_error("IndexError", "list index out of range")
            ids, args = self.normalize_ids(args[0]), args[1:]
        records = BaseModel(self, model, ids, context)
        return self.call_python(getattr(records, method), args, kwargs)

    def check_method(self, model_name: str, method) -> None:
        if not isinstance(method, str) or method.startswith("_"):
            raise OdooError("odoo.exceptions.AccessError",
                            f"Private methods (such as '{model_name}.{method}') cannot be called remotely.", 403)
        if method in WRITE_METHODS:
            raise user_error(f"The simulator is read-only: {model_name}.{method} is not available.")
        if method not in MODEL_METHODS and method not in RECORD_METHODS:
            raise python_error("AttributeError", f"The method '{model_name}.{method}' does not exist")

    @staticmethod
    def normalize_ids(ids) -> list[int]:
        if ids is None or ids is False:
            return []
        if isinstance(ids, int) and not isinstance(ids, bool):
            return [ids]
        try:
            return [int(i) for i in ids]
        except (TypeError, ValueError):
            raise python_error("TypeError", f"invalid ids: {ids!r}") from None

    # JSON-2

    def json2(self, req: common.Request, parts: list[str]) -> common.Response:
        database = req.header("X-Odoo-Database")
        if database is not None and database != self.database:
            return common.Response(404, NO_DATABASE_PAGE, HTML)
        try:
            if req.method != "POST" or len(parts) != 2 or not all(parts):
                raise werkzeug_error(404, "NotFound", "Did you mean POST /json/2/<model>/<method>?")
            mimetype = (req.header("Content-Type") or "").split(";")[0].strip().lower()
            if mimetype != "application/json":
                return common.Response(415, UNSUPPORTED_PAGE, HTML, [("Accept", "application/json")])
            self.check_bearer(req.header("Authorization"))
            try:
                body = json.loads(req.body or b"")
            except ValueError as exc:
                raise werkzeug_error(400, "BadRequest", f"could not parse the body as json: {exc}") from None
            return common.Response(200, common.dumps(self.call_json2(parts[0], parts[1], body)), JSON)
        except OdooError as exc:
            headers = [("WWW-Authenticate", "Bearer")] if exc.status == 401 else []
            data = self.error_data(exc)
            ordered = {key: data[key] for key in ("name", "message", "arguments", "context", "debug")}
            return common.Response(exc.status, common.dumps(ordered), JSON, headers)

    def check_bearer(self, header) -> None:
        match = BEARER_RE.match(header or "")
        if match is None:
            raise werkzeug_error(401, "Unauthorized",
                                 "User not authenticated, use an API Key with a Bearer Authorization header.")
        if match.group(1).strip() != self.api_key:
            raise werkzeug_error(401, "Unauthorized", "Invalid apikey")

    def call_json2(self, model_name: str, method: str, body):
        model = self.registry.models.get(model_name)
        if model is None:
            raise werkzeug_error(404, "NotFound", f"the model '{model_name}' does not exist")
        try:
            self.check_method(model_name, method)
        except OdooError as exc:
            if exc.name == "builtins.AttributeError":
                raise werkzeug_error(404, "NotFound", exc.message) from None
            raise
        kwargs = dict(body) if isinstance(body, dict) else {}
        ids = self.normalize_ids(kwargs.pop("ids", []))
        context = kwargs.pop("context", None) or {}
        if ids and method in MODEL_METHODS:
            raise werkzeug_error(422, "UnprocessableEntity", f"cannot call {model_name}.{method} with ids")
        function = getattr(BaseModel(self, model, ids, context), method)
        try:
            inspect.signature(function).bind(**kwargs)
        except TypeError as exc:
            raise werkzeug_error(422, "UnprocessableEntity", str(exc)) from None
        return function(**kwargs)

    # ORM

    def matching(self, model: Model, domain, context: dict) -> tuple[tuple, list[int]]:
        active_test = context.get("active_test", True) is not False
        if domain is None or domain is False:
            domain = []
        mentions_active = isinstance(domain, (list, tuple)) and any(
            isinstance(leaf, (list, tuple)) and len(leaf) == 3 and leaf[0] == "active" for leaf in domain)
        use_active = active_test and model.active_index is not None and not mentions_active
        key = (model.name, json.dumps(domain, default=str), use_active, active_test)
        cached = self.cache.get(key)
        if cached is not None:
            return key, cached
        try:
            predicate = Evaluator(self.registry, model, self.version, active_test).compile(domain)
        except DomainError as exc:
            raise python_error("ValueError", str(exc)) from None
        active = model.active_index
        indices = [i for i, row in enumerate(model.rows) if (not use_active or row[active]) and predicate(row)]
        self.cache.put(key, indices)
        return key, indices

    def search(self, model: Model, domain, offset, limit, order, context: dict) -> list[int]:
        key, indices = self.matching(model, domain, context)
        order_text = order or model.order
        keys = self.order_keys(model, order_text)
        sorted_key = key + (order_text,)
        ordered = self.cache.get(sorted_key)
        if ordered is None:
            ordered = list(indices)
            common.sort_rows(ordered, model.rows, keys)
            self.cache.put(sorted_key, ordered)
        start = int(offset or 0)
        return ordered[start:start + int(limit)] if limit else ordered[start:]

    def order_keys(self, model: Model, order: str) -> list:
        if not isinstance(order, str) or not ORDER_RE.match(order):
            raise user_error(f'Invalid "order" specified ({order}). A valid "order" specification is a '
                             "comma-separated list of valid field names (optionally followed by asc/desc "
                             "for the direction)")
        keys = []
        for term in order.split(","):
            words = term.split()
            name = words[0].strip('"')
            field = model.fields.get(name)
            if field is None:
                raise python_error("ValueError", f"Invalid field '{name}' on model '{model.name}'")
            descending = len(words) > 1 and words[1].lower() == "desc"
            nulls = " ".join(words[-2:]).lower() if len(words) >= 3 else ""
            nulls_first = descending if not nulls else nulls == "nulls first"
            keys.append((field.sort_getter(self.registry), descending, nulls_first))
        return keys

    def check_fields(self, model: Model, fields) -> list[str]:
        if not fields:
            return list(model.fields)
        if isinstance(fields, str):
            fields = [fields]
        names = ["id"]
        for name in fields:
            if name not in model.fields:
                where = f"'{model.name}'" if self.version >= 19 else f"model '{model.name}'"
                raise python_error("ValueError", f"Invalid field {name!r} on {where}")
            if name not in names:
                names.append(name)
        return names

    def describe(self, field: Field) -> dict:
        spec = field.spec
        kind = field.type
        listed = kind in ("one2many", "many2many")
        info = {
            "change_default": False, "company_dependent": False, "default_export_compatible": False,
            "depends": [], "exportable": True, "manual": False, "name": field.name,
            "readonly": spec.get("readonly", field.name in ("id", "display_name")),
            "required": spec.get("required", False), "searchable": spec.get("searchable", True),
            "sortable": spec.get("sortable", field.store and not listed), "store": field.store,
            "string": field.string, "type": kind,
        }
        aggregator = "sum" if kind in NUMERIC and field.name != "id" else None
        info["aggregator" if self.version >= 18 else "group_operator"] = spec.get("aggregator", aggregator)
        if self.version >= 18:
            info["groupable"] = spec.get("groupable", field.store and not listed)
        for key in ("help", "groups", "related"):
            info[key] = spec.get(key)
        if kind == "char":
            info.update(size=spec.get("size"), translate=spec.get("translate", False), trim=spec.get("trim", True))
        elif kind in ("text", "html"):
            info["translate"] = spec.get("translate", False)
        elif kind == "float":
            info["digits"] = spec.get("digits")
        elif kind == "monetary":
            info["currency_field"] = spec.get("currency_field", "currency_id")
        elif kind == "selection":
            info["selection"] = [list(option) for option in spec.get("selection") or []]
        if kind in RELATIONAL:
            info.update(relation=field.relation, context=spec.get("context", {}), domain=spec.get("domain", []))
            if self.version >= 18:
                info["allow_hierachy_operators"] = "parent_id" in self.registry.get(field.relation).fields
            if kind == "one2many":
                info["relation_field"] = field.relation_field
        return {key: info[key] for key in sorted(info) if info[key] is not None}


def add_arguments(parser) -> None:
    parser.add_argument("--data", required=True, help="folder with schema.json and <model>.jsonl files")
    parser.add_argument("--version", default="19.0", choices=["17.0", "18.0", "19.0"],
                        help="Odoo version to imitate (default 19.0)")


def build(args) -> OdooApp:
    return OdooApp(args.data, version=args.version)


if __name__ == "__main__":
    common.main("odoo", 18083, build, add_arguments)
