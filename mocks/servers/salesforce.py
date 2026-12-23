"""Salesforce REST simulator: OAuth client credentials, describe, SOQL query with cursors, limits."""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
import string
import sys
import threading
import time
from collections import OrderedDict
from datetime import datetime, timezone
from operator import itemgetter
from pathlib import Path

from . import common
from . import soql
from .soql import SoqlError

ORG_ID = "00D5f000000TRAMAEA"
USER_ID = "0055f000000TRAMAAA"
API_LIMIT = 15000
MIN_VERSION = 31
SOAP_TYPES = {
    "id": "tns:ID", "reference": "tns:ID", "boolean": "xsd:boolean", "int": "xsd:int",
    "long": "xsd:long", "double": "xsd:double", "currency": "xsd:double", "percent": "xsd:double",
    "date": "xsd:date", "datetime": "xsd:dateTime", "time": "xsd:time",
}
DEFAULT_LENGTH = {"id": 18, "reference": 18, "string": 255, "textarea": 32768, "picklist": 255,
                  "multipicklist": 4099, "email": 80, "phone": 40, "url": 255, "combobox": 255}
NOT_FOUND = [{"errorCode": "NOT_FOUND", "message": "The requested resource does not exist"}]
BASE62 = string.digits + string.ascii_uppercase + string.ascii_lowercase


def release_label(version: int) -> str:
    n = version - 20
    season = ("Winter", "Spring", "Summer")[n % 3]
    apostrophe = "\u2019" if version == 42 else "'"
    return f"{season} {apostrophe}{11 + n // 3:02d}"


def label_from_name(name: str) -> str:
    base = name[:-3] if name.endswith("__c") else name
    if base.endswith("Id") and len(base) > 2:
        base = base[:-2] + " ID"
    words = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", base).replace("_", " ")
    return words.strip()


class Field:
    def __init__(self, name: str, spec: dict, index: int):
        self.name = name
        self.index = index
        self.spec = spec
        self.type = spec.get("type", "string")
        reference_to = spec.get("referenceTo") or []
        self.reference_to = [reference_to] if isinstance(reference_to, str) else list(reference_to)
        self.relationship_name = spec.get("relationshipName")
        if self.type == "reference" and not self.relationship_name and name.endswith("Id"):
            self.relationship_name = name[:-2]
        self.label = spec.get("label") or label_from_name(name)
        self.soap_type = SOAP_TYPES.get(self.type, "xsd:string")
        self.sortable = self.type not in ("textarea", "multipicklist")

    def parse(self, value):
        if value is None:
            return False if self.type == "boolean" else None
        t = self.type
        if t == "boolean":
            return value if isinstance(value, bool) else str(value).lower() == "true"
        if t in ("int", "long"):
            return int(value)
        if t in ("double", "currency", "percent"):
            return float(value)
        if t == "date":
            return common.parse_date(value)
        if t == "datetime":
            return common.parse_datetime(value)
        return value if isinstance(value, str) else str(value)

    def wire(self, value):
        if value is None:
            return None
        if self.type == "date":
            return value.isoformat()
        if self.type == "datetime":
            return value.strftime("%Y-%m-%dT%H:%M:%S.") + f"{value.microsecond // 1000:03d}+0000"
        return value

    def picklist_values(self) -> list[dict]:
        values = self.spec.get("picklistValues") or self.spec.get("values") or []
        out = []
        for item in values:
            if isinstance(item, dict):
                value = item.get("value")
                out.append({"active": item.get("active", True), "defaultValue": item.get("defaultValue", False),
                            "label": item.get("label", value), "validFor": None, "value": value})
            else:
                out.append({"active": True, "defaultValue": False, "label": item, "validFor": None,
                            "value": item})
        return out

    def describe(self) -> dict:
        t = self.type
        spec = self.spec
        stringy = t in soql.STRING_TYPES
        length = spec.get("length", DEFAULT_LENGTH.get(t, 0)) if stringy else 0
        numeric = t in ("double", "currency", "percent")
        precision = spec.get("precision", 18) if numeric else 0
        scale = spec.get("scale", 2 if t in ("currency", "percent") else 0) if numeric else 0
        audit = self.name in ("Id", "CreatedDate", "CreatedById", "LastModifiedDate", "LastModifiedById",
                              "SystemModstamp")
        nillable = spec.get("nillable", not (t in ("id", "boolean") or audit or self.name == "Name"))
        out = {
            "aggregatable": t not in ("textarea", "multipicklist"),
            "aiPredictionField": False,
            "autoNumber": False,
            "byteLength": length * 3 if stringy and t not in ("id", "reference") else length,
            "calculated": False,
            "calculatedFormula": None,
            "cascadeDelete": False,
            "caseSensitive": False,
            "compoundFieldName": None,
            "controllerName": None,
            "createable": not (t == "id" or audit),
            "custom": self.name.endswith("__c"),
            "defaultValue": False if t == "boolean" else None,
            "defaultValueFormula": None,
            "defaultedOnCreate": t in ("id", "boolean") or audit,
            "dependentPicklist": False,
            "deprecatedAndHidden": False,
            "digits": spec.get("digits", 9) if t == "int" else (18 if t == "long" else 0),
            "displayLocationInDecimal": False,
            "encrypted": False,
            "externalId": spec.get("externalId", False),
            "extraTypeInfo": None,
            "filterable": t not in ("textarea",),
            "filteredLookupInfo": None,
            "formulaTreatNullNumberAsZero": False,
            "groupable": t not in ("double", "currency", "percent", "textarea", "datetime", "multipicklist"),
            "highScaleNumber": False,
            "htmlFormatted": False,
            "idLookup": t == "id",
            "inlineHelpText": spec.get("help"),
            "label": self.label,
            "length": length,
            "mask": None,
            "maskType": None,
            "name": self.name,
            "nameField": self.name == "Name",
            "namePointing": len(self.reference_to) > 1,
            "nillable": nillable,
            "permissionable": nillable and not audit,
            "picklistValues": self.picklist_values() if t in ("picklist", "multipicklist", "combobox") else [],
            "polymorphicForeignKey": len(self.reference_to) > 1,
            "precision": precision,
            "queryByDistance": False,
            "referenceTargetField": None,
            "referenceTo": self.reference_to if t == "reference" else [],
            "relationshipName": self.relationship_name if t == "reference" else None,
            "relationshipOrder": None,
            "restrictedDelete": False,
            "restrictedPicklist": False,
            "scale": scale,
            "searchPrefilterable": t == "reference",
            "soapType": self.soap_type,
            "sortable": self.sortable,
            "type": t,
            "unique": spec.get("unique", False),
            "updateable": not (t == "id" or audit),
            "writeRequiresMasterRead": False,
        }
        for key, value in spec.items():
            if key in out and key not in ("type", "name", "picklistValues", "referenceTo"):
                out[key] = value
        return out


class SObject:
    def __init__(self, name: str, spec: dict, records: list[dict]):
        self.name = name
        self.label = spec.get("label") or label_from_name(name)
        self.label_plural = spec.get("labelPlural") or (self.label + "s")
        fields_spec = spec.get("fields") or {}
        self.fields = [Field(fname, fspec or {}, i) for i, (fname, fspec) in enumerate(fields_spec.items())]
        self.by_lower = {f.name.lower(): f for f in self.fields}
        self.relationships = {f.relationship_name.lower(): f for f in self.fields
                              if f.type == "reference" and f.relationship_name}
        intern = common.Interner()
        self.rows = [tuple(intern(f.parse(record.get(f.name))) for f in self.fields) for record in records]
        self.id_field = self.by_lower.get("id")
        self.by_id: dict[str, int] = {}
        if self.id_field is not None:
            for i, row in enumerate(self.rows):
                value = row[self.id_field.index]
                if value:
                    self.by_id.setdefault(value[:15], i)
        prefix = spec.get("keyPrefix")
        if not prefix and self.rows and self.id_field is not None and self.rows[0][self.id_field.index]:
            prefix = self.rows[0][self.id_field.index][:3]
        self.key_prefix = prefix

    def record_url(self, version: str, row) -> str:
        url = f"/services/data/v{version}/sobjects/{self.name}"
        if self.id_field is not None and row[self.id_field.index]:
            url += f"/{row[self.id_field.index]}"
        return url

    def global_entry(self, version: str) -> dict:
        base = f"/services/data/v{version}/sobjects/{self.name}"
        return {
            "activateable": False, "associateEntityType": None, "associateParentEntity": None,
            "createable": True, "custom": self.name.endswith("__c"), "customSetting": False,
            "deepCloneable": False, "deletable": True, "deprecatedAndHidden": False, "feedEnabled": False,
            "hasSubtypes": False, "isInterface": False, "isSubtype": False, "keyPrefix": self.key_prefix,
            "label": self.label, "labelPlural": self.label_plural, "layoutable": True, "mergeable": False,
            "mruEnabled": True, "name": self.name, "queryable": True, "replicateable": True,
            "retrieveable": True, "searchable": True, "triggerable": True, "undeletable": True,
            "updateable": True,
            "urls": {"rowTemplate": base + "/{ID}", "defaultValues": base + "/defaultValues?recordTypeId&fields",
                     "describe": base + "/describe", "sobject": base},
        }


class Catalog:
    def __init__(self, objects: dict[str, SObject]):
        self.objects = objects
        self.by_lower = {name.lower(): obj for name, obj in objects.items()}

    def get(self, name: str) -> SObject | None:
        return self.by_lower.get(name.lower())

    def lookup(self, field: Field, value):
        """Target object and row of a reference value, or (None, None)."""
        if value is None:
            return None, None
        for target_name in field.reference_to:
            target = self.get(target_name)
            if target is not None:
                index = target.by_id.get(value[:15])
                if index is not None:
                    return target, target.rows[index]
        return None, None

    def resolve_path(self, sobject: SObject, path: list[str], pos: int, text: str):
        """Field definition and getter(row) for a field path such as Owner.Name."""
        current = sobject
        hops: list[Field] = []
        for segment in path[:-1]:
            ref = current.relationships.get(segment.lower())
            if ref is None:
                raise SoqlError("INVALID_FIELD", f"Didn't understand relationship '{segment}' in field path. "
                                "If you are attempting to use a custom relationship, be sure to append the "
                                "'__r' after the custom relationship name. Please reference your WSDL or the "
                                "describe call for the appropriate names.", pos)
            target = next((self.get(n) for n in ref.reference_to if self.get(n) is not None), None)
            if target is None:
                raise SoqlError("INVALID_FIELD", f"Didn't understand relationship '{segment}' in field path. "
                                "Please reference your WSDL or the describe call for the appropriate names.", pos)
            hops.append(ref)
            current = target
        field = current.by_lower.get(path[-1].lower())
        if field is None:
            name = text if len(path) == 1 else path[-1]
            raise SoqlError("INVALID_FIELD", f"No such column '{name}' on entity '{current.name}'. If you are "
                            "attempting to use a custom field, be sure to append the '__c' after the custom "
                            "field name. Please reference your WSDL or the describe call for the appropriate "
                            "names.", pos)
        getter = itemgetter(field.index)
        for ref in reversed(hops):
            getter = self._through(ref, getter)
        return field, getter

    def _through(self, ref: Field, inner):
        index = ref.index

        def follow(row):
            _, target_row = self.lookup(ref, row[index])
            return None if target_row is None else inner(target_row)

        return follow


class Projection:
    """The SELECT list as a tree: plain fields and nested relationship objects, in order."""

    def __init__(self, catalog: Catalog, sobject: SObject):
        self.catalog = catalog
        self.sobject = sobject
        self.nodes: list = []
        self.names: dict[str, object] = {}

    def add(self, path: list[str], pos: int, text: str) -> None:
        if len(path) == 1:
            field = self.sobject.by_lower.get(path[0].lower())
            if field is None:
                self.catalog.resolve_path(self.sobject, path, pos, text)
            key = field.name.lower()
            if key in self.names:
                raise SoqlError("MALFORMED_QUERY", f"duplicate field selected: {field.name}", pos)
            self.names[key] = field
            self.nodes.append(("field", field))
            return
        ref = self.sobject.relationships.get(path[0].lower())
        if ref is None:
            self.catalog.resolve_path(self.sobject, path, pos, text)
        key = "rel:" + ref.relationship_name.lower()
        child = self.names.get(key)
        if child is None:
            target = next(self.catalog.get(n) for n in ref.reference_to if self.catalog.get(n) is not None)
            child = Projection(self.catalog, target)
            self.names[key] = child
            self.nodes.append(("rel", ref, child))
        child.add(path[1:], pos, text)

    def render(self, row, version: str, sobject: SObject | None = None) -> dict:
        sobject = sobject or self.sobject
        record = {"attributes": {"type": sobject.name, "url": sobject.record_url(version, row)}}
        for node in self.nodes:
            if node[0] == "field":
                field = node[1]
                target_field = sobject.by_lower.get(field.name.lower(), field)
                record[field.name] = target_field.wire(row[target_field.index])
            else:
                _, ref, child = node
                local = sobject.by_lower.get(ref.name.lower())
                target, target_row = self.catalog.lookup(local, row[local.index]) if local else (None, None)
                record[ref.relationship_name] = None if target_row is None else child.render(
                    target_row, version, target)
        return record


class SalesforceApp(common.App):
    server_header = "sfdcedge"

    def __init__(self, data_dir: Path, client_id: str = "trama-demo", client_secret: str = "demo-secret",
                 token_ttl: int = 7200, batch_size: int = 2000, max_version: int = 62,
                 max_locators: int = 10, now=None):
        self.client_id = client_id
        self.client_secret = client_secret
        self.token_ttl = token_ttl
        self.batch_size = batch_size
        self.max_version = max_version
        self.max_locators = max_locators
        self.clock = now or (lambda: datetime.now(timezone.utc))
        schema = common.read_json(Path(data_dir) / "schema.json")
        objects = {}
        for name, spec in (schema.get("objects") or {}).items():
            objects[name] = SObject(name, spec or {}, common.read_jsonl(Path(data_dir) / f"{name}.jsonl"))
        self.catalog = Catalog(objects)
        self.tokens: dict[str, float] = {}
        self.locators: OrderedDict = OrderedDict()
        self.lock = threading.Lock()
        self.api_usage = 0

    # -- entry point -------------------------------------------------------------------

    def handle(self, req: common.Request) -> common.Response:
        path = req.path
        if path == "/services/oauth2/token":
            return self.token(req)
        if path == "/services/oauth2/revoke":
            return self.revoke(req)
        if path in ("/services/data", "/services/data/"):
            return common.json_response(200, self.versions())
        match = re.fullmatch(r"/services/data/v(\d+)\.0(/.*)?", path)
        if match:
            version = int(match.group(1))
            if not MIN_VERSION <= version <= self.max_version:
                return common.json_response(404, NOT_FOUND)
            return self.api(req, f"{version}.0", match.group(2) or "/")
        if path.startswith("/id/"):
            denied = self.check_token(req)
            return denied or self.identity(req)
        return common.json_response(404, NOT_FOUND)

    def versions(self) -> list[dict]:
        return [{"label": release_label(v), "url": f"/services/data/v{v}.0", "version": f"{v}.0"}
                for v in range(MIN_VERSION, self.max_version + 1)]

    # -- OAuth ---------------------------------------------------------------------------

    def token(self, req: common.Request) -> common.Response:
        if req.method != "POST":
            return common.json_response(400, {"error": "invalid_request", "error_description": "must use HTTP POST"})
        params = dict(req.query)
        if "form-urlencoded" in (req.header("Content-Type") or ""):
            params.update(req.form())
        auth = req.header("Authorization") or ""
        if auth[:6].lower() == "basic ":
            try:
                cid, _, secret = base64.b64decode(auth[6:].strip()).decode("utf-8").partition(":")
                params.setdefault("client_id", cid)
                params.setdefault("client_secret", secret)
            except (ValueError, UnicodeDecodeError):
                pass
        if params.get("grant_type") != "client_credentials":
            return common.json_response(400, {"error": "unsupported_grant_type",
                                              "error_description": "grant type not supported"})
        if params.get("client_id") != self.client_id:
            return common.json_response(400, {"error": "invalid_client_id",
                                              "error_description": "client identifier invalid"})
        if not hmac.compare_digest(params.get("client_secret", ""), self.client_secret):
            return common.json_response(400, {"error": "invalid_client",
                                              "error_description": "invalid client credentials"})
        token = ORG_ID[:15] + "!" + secrets.token_urlsafe(72)
        issued = str(int(time.time() * 1000))
        with self.lock:
            self.tokens[token] = self.clock().timestamp()
        identity = f"{req.base_url}/id/{ORG_ID}/{USER_ID}"
        signature = base64.b64encode(hmac.new(self.client_secret.encode(), (identity + issued).encode(),
                                              hashlib.sha256).digest()).decode()
        return common.json_response(200, {
            "access_token": token, "signature": signature, "scope": "api", "instance_url": req.base_url,
            "id": identity, "token_type": "Bearer", "issued_at": issued})

    def revoke(self, req: common.Request) -> common.Response:
        params = dict(req.query)
        if req.body:
            params.update(req.form())
        with self.lock:
            self.tokens.pop(params.get("token", ""), None)
        return common.Response(200, b"")

    def check_token(self, req: common.Request) -> common.Response | None:
        auth = (req.header("Authorization") or "").strip()
        scheme, _, token = auth.partition(" ")
        if auth and scheme.lower() not in ("bearer", "oauth"):
            return common.json_response(401, [{"message": "INVALID_AUTH_HEADER",
                                               "errorCode": "INVALID_AUTH_HEADER"}])
        with self.lock:
            issued = self.tokens.get(token.strip())
            valid = issued is not None and self.clock().timestamp() - issued < self.token_ttl
            if issued is not None and not valid:
                del self.tokens[token.strip()]
        if not valid:
            return common.json_response(401, [{"message": "Session expired or invalid",
                                               "errorCode": "INVALID_SESSION_ID"}],
                                        [("WWW-Authenticate", "Token")])
        return None

    def identity(self, req: common.Request) -> common.Response:
        return common.json_response(200, {
            "id": f"{req.base_url}/id/{ORG_ID}/{USER_ID}", "asserted_user": True, "user_id": USER_ID,
            "organization_id": ORG_ID, "username": "integracion@trama-demo.example",
            "nick_name": "integracion", "display_name": "Integración Trama", "email": "integracion@trama-demo.example",
            "active": True, "user_type": "STANDARD", "language": "es", "locale": "es_CL", "utcOffset": 0,
            "urls": {"rest": f"{req.base_url}/services/data/v{{version}}/",
                     "sobjects": f"{req.base_url}/services/data/v{{version}}/sobjects/",
                     "query": f"{req.base_url}/services/data/v{{version}}/query/"}})

    # -- REST API ------------------------------------------------------------------------

    def api(self, req: common.Request, version: str, rest: str) -> common.Response:
        denied = self.check_token(req)
        if denied:
            return denied
        with self.lock:
            self.api_usage += 1
            usage = self.api_usage
        resp = self.route(req, version, rest)
        resp.headers.append(("Sforce-Limit-Info", f"api-usage={usage}/{API_LIMIT}"))
        return resp

    def route(self, req: common.Request, version: str, rest: str) -> common.Response:
        rest = rest.rstrip("/") or "/"
        if req.method not in ("GET", "HEAD"):
            return common.json_response(405, [{"errorCode": "METHOD_NOT_ALLOWED",
                                               "message": f"HTTP Method '{req.method}' not allowed. "
                                                          "Allowed are GET,HEAD"}])
        if rest == "/":
            base = f"/services/data/v{version}"
            return common.json_response(200, {
                "query": base + "/query", "queryAll": base + "/queryAll", "sobjects": base + "/sobjects",
                "limits": base + "/limits", "identity": f"{req.base_url}/id/{ORG_ID}/{USER_ID}"})
        if rest == "/limits":
            return common.json_response(200, self.limits())
        if rest in ("/query", "/queryAll"):
            text = req.arg("q")
            if text is None or not text.strip():
                return common.json_response(400, [{"message": "A query string has to be specified",
                                                   "errorCode": "MALFORMED_QUERY"}])
            return self.query(req, version, text)
        match = re.fullmatch(r"/query(?:All)?/([^/]+)", rest)
        if match:
            return self.next_batch(version, match.group(1))
        if rest == "/sobjects":
            return common.json_response(200, {"encoding": "UTF-8", "maxBatchSize": 200, "sobjects": [
                obj.global_entry(version) for obj in self.catalog.objects.values()]})
        match = re.fullmatch(r"/sobjects/([^/]+)(?:/([^/]+))?", rest)
        if match:
            sobject = self.catalog.get(match.group(1))
            if sobject is None:
                return common.json_response(404, NOT_FOUND)
            tail = match.group(2)
            if tail is None:
                return common.json_response(200, {"objectDescribe": sobject.global_entry(version),
                                                  "recentItems": []})
            if tail == "describe":
                return common.json_response(200, self.describe(sobject, version))
            return self.record(req, sobject, tail, version)
        return common.json_response(404, [{"message": "The requested resource does not exist",
                                           "errorCode": "NOT_FOUND"}])

    def limits(self) -> dict:
        def pair(maximum, used=0):
            return {"Max": maximum, "Remaining": max(maximum - used, 0)}

        return {
            "ConcurrentAsyncGetReportInstances": pair(200), "ConcurrentSyncReportRuns": pair(20),
            "DailyApiRequests": pair(API_LIMIT, self.api_usage), "DailyAsyncApexExecutions": pair(250000),
            "DailyBulkApiBatches": pair(15000), "DailyBulkV2QueryFileStorageMB": pair(976562),
            "DailyBulkV2QueryJobs": pair(10000), "DataStorageMB": pair(1024), "FileStorageMB": pair(2048),
            "HourlyTimeBasedWorkflow": pair(50), "MassEmail": pair(10), "SingleEmail": pair(15),
        }

    def describe(self, sobject: SObject, version: str) -> dict:
        children = []
        for other in self.catalog.objects.values():
            for f in other.fields:
                if f.type == "reference" and sobject.name in f.reference_to:
                    children.append({"cascadeDelete": False, "childSObject": other.name,
                                     "deprecatedAndHidden": False, "field": f.name,
                                     "junctionIdListNames": [], "junctionReferenceTo": [],
                                     "relationshipName": f.spec.get("childRelationshipName"),
                                     "restrictedDelete": False})
        entry = sobject.global_entry(version)
        entry.update({"actionOverrides": [], "childRelationships": children, "compactLayoutable": True,
                      "fields": [f.describe() for f in sobject.fields], "listviewable": None,
                      "lookupLayoutable": None, "namedLayoutInfos": [], "networkScopeFieldName": None,
                      "recordTypeInfos": [], "searchLayoutable": True, "supportedScopes": [
                          {"label": "Todos", "name": "everything"}]})
        return dict(sorted(entry.items()))

    def record(self, req, sobject: SObject, record_id: str, version: str) -> common.Response:
        index = sobject.by_id.get(record_id[:15]) if soql.valid_id(record_id) else None
        if index is None:
            return common.json_response(404, NOT_FOUND)
        row = sobject.rows[index]
        wanted = req.arg("fields")
        fields = sobject.fields
        if wanted:
            fields = []
            for name in wanted.split(","):
                f = sobject.by_lower.get(name.strip().lower())
                if f is None:
                    return common.json_response(400, [{"errorCode": "INVALID_FIELD",
                                                       "message": f"No such column '{name.strip()}' on sobject of "
                                                                  f"type {sobject.name}"}])
                fields.append(f)
        out = {"attributes": {"type": sobject.name, "url": sobject.record_url(version, row)}}
        for f in fields:
            out[f.name] = f.wire(row[f.index])
        return common.json_response(200, out)

    # -- SOQL ----------------------------------------------------------------------------

    def query(self, req, version: str, text: str) -> common.Response:
        try:
            body = self.run_query(req, version, text)
        except SoqlError as error:
            return common.json_response(400, [{"message": error.render(text), "errorCode": error.code}])
        return common.json_response(200, body)

    def requested_batch(self, req) -> int:
        options = req.header("Sforce-Query-Options") or ""
        match = re.search(r"batchSize\s*=\s*(\d+)", options)
        if not match:
            return self.batch_size
        return max(200, min(2000, int(match.group(1))))

    def run_query(self, req, version: str, text: str) -> dict:
        query = soql.parse(text)
        sobject = self.catalog.get(query.sobject)
        if sobject is None:
            raise SoqlError("INVALID_TYPE", f"sObject type '{query.sobject}' is not supported. If you are "
                            "attempting to use a custom object, be sure to append the '__c' after the entity "
                            "name. Please reference your WSDL or the describe call for the appropriate names.",
                            query.sobject_pos)
        now = self.clock()
        compiler = soql.Compiler(self.catalog, sobject, query, now.date(), now)
        aggregate = any(item.function for item in query.items) or bool(query.group_by)
        projection = None
        if not query.count_only and not aggregate:
            projection = Projection(self.catalog, sobject)
            for item in query.items:
                path = list(item.field.path)
                if query.alias and len(path) > 1 and path[0].lower() == query.alias.lower():
                    path = path[1:]
                projection.add(path, item.field.pos, item.field.text)
        predicate = compiler.predicate(query.where)
        sort_keys = compiler.sort_keys()
        if query.offset is not None and query.offset > soql.MAX_OFFSET:
            raise SoqlError("NUMBER_OUTSIDE_VALID_RANGE",
                            f"Maximum SOQL offset allowed for apiName {sobject.name} is {soql.MAX_OFFSET}")
        rows = sobject.rows
        indices = [i for i, row in enumerate(rows) if predicate(row)] if predicate else list(range(len(rows)))
        if aggregate:
            return self.aggregate(compiler, query, sobject, indices, sort_keys)
        if sort_keys:
            common.sort_rows(indices, rows, sort_keys)
        if query.offset:
            indices = indices[query.offset:]
        if query.limit is not None:
            indices = indices[:query.limit]
        if query.count_only:
            return {"totalSize": len(indices), "done": True, "records": []}
        batch = self.requested_batch(req)
        records = [projection.render(rows[i], version) for i in indices[:batch]]
        body = {"totalSize": len(indices), "done": True}
        if len(indices) > batch and query.offset is None:
            locator = self.open_locator(sobject, projection, indices, batch)
            body["done"] = False
            body["nextRecordsUrl"] = f"/services/data/v{version}/query/{locator}-{batch}"
        body["records"] = records
        return body

    def aggregate(self, compiler, query, sobject: SObject, indices: list[int], sort_keys) -> dict:
        if query.count_only:
            raise SoqlError("MALFORMED_QUERY", "COUNT() and GROUP BY cannot be used together")
        groups_by = []
        for ref in query.group_by:
            field, getter = compiler.resolve(ref)
            groups_by.append((ref, field, getter))
        grouped_names = {".".join(ref.path).lower() for ref, _, _ in groups_by}
        columns = []
        expr = 0
        for item in query.items:
            if item.function is None:
                if item.field.text.lower() not in grouped_names:
                    raise SoqlError("MALFORMED_QUERY", f"Field must be grouped or aggregated: {item.field.text}",
                                    item.pos)
                field, getter = compiler.resolve(item.field)
                columns.append((field.name, None, field, getter))
                continue
            name = item.alias
            if name is None:
                name = f"expr{expr}"
                expr += 1
            if item.field is None:
                columns.append((name, "COUNT", None, None))
                continue
            field, getter = compiler.resolve(item.field)
            if item.function in ("SUM", "AVG") and field.type not in soql.NUMBER_TYPES:
                raise SoqlError("MALFORMED_QUERY", f"field {field.name} does not support aggregate operator "
                                f"{item.function}", item.pos)
            columns.append((name, item.function, field, getter))
        rows = sobject.rows
        groups: dict = {}
        for i in indices:
            key = tuple(getter(rows[i]) for _, _, getter in groups_by)
            groups.setdefault(key, []).append(rows[i])
        if not groups_by and not groups:
            groups[()] = []
        records = []
        for members in groups.values():
            record = {"attributes": {"type": "AggregateResult"}}
            for name, function, field, getter in columns:
                if function is None:
                    record[name] = field.wire(getter(members[0]))
                    continue
                values = [v for v in (getter(r) for r in members)] if getter else members
                present = [v for v in values if v is not None] if getter else values
                if function == "COUNT":
                    record[name] = len(present)
                elif function == "COUNT_DISTINCT":
                    record[name] = len(set(present))
                elif not present:
                    record[name] = None
                elif function == "SUM":
                    record[name] = sum(present)
                elif function == "AVG":
                    record[name] = sum(present) / len(present)
                else:
                    record[name] = field.wire(min(present) if function == "MIN" else max(present))
            records.append(record)
        if query.limit is not None:
            records = records[:query.limit]
        return {"totalSize": len(records), "done": True, "records": records}

    def open_locator(self, sobject, projection, indices, batch) -> str:
        locator = "01g" + "".join(secrets.choice(BASE62) for _ in range(15))
        with self.lock:
            self.locators[locator] = (sobject, projection, indices, batch, self.clock().timestamp())
            while len(self.locators) > self.max_locators:
                self.locators.popitem(last=False)
        return locator

    def next_batch(self, version: str, token: str) -> common.Response:
        match = re.fullmatch(r"([0-9A-Za-z]{15,18})-(\d+)", token)
        if not match:
            locator = token.split("-")[0]
            return common.json_response(400, [{
                "message": "invalid query locator", "errorCode": "INVALID_QUERY_LOCATOR",
                "extendedErrorDetails": [{"extendedErrorCode": "INVALID_QUERY_LOCATOR_FORMAT",
                                          "message": f"The format of the query locator({locator}) isn't valid."}]}])
        locator, start = match.group(1), int(match.group(2))
        with self.lock:
            state = self.locators.get(locator)
            if state is not None:
                self.locators.move_to_end(locator)
        if state is None:
            return common.json_response(400, [{
                "message": "invalid query locator", "errorCode": "INVALID_QUERY_LOCATOR",
                "extendedErrorDetails": [{"extendedErrorCode": "QUERY_LOCATOR_NOT_FOUND"}]}])
        sobject, projection, indices, batch, _ = state
        page = indices[start:start + batch]
        body = {"totalSize": len(indices), "done": start + batch >= len(indices)}
        if not body["done"]:
            body["nextRecordsUrl"] = f"/services/data/v{version}/query/{locator}-{start + batch}"
        body["records"] = [projection.render(sobject.rows[i], version) for i in page]
        return common.json_response(200, body)


def build(args) -> SalesforceApp:
    clock = None
    if args.now:
        fixed = common.parse_datetime(args.now)
        clock = lambda: fixed
    return SalesforceApp(Path(args.data), token_ttl=args.token_ttl, batch_size=args.batch_size, now=clock)


def add_arguments(parser) -> None:
    parser.add_argument("--data", required=True, help="folder with schema.json and <Object>.jsonl")
    parser.add_argument("--token-ttl", type=int, default=7200, help="seconds an access token lives (default 7200)")
    parser.add_argument("--batch-size", type=int, default=2000, help="records per query batch (default 2000)")
    parser.add_argument("--now", help="fixed current time for date literals, ISO 8601 (default: the clock)")


if __name__ == "__main__":
    try:
        common.main("salesforce", 18081, build, add_arguments)
    except common.DataError as exc:
        sys.exit(f"salesforce: {exc}")
