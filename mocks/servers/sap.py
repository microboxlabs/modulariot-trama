"""SAP S/4HANA OData simulator: Gateway V2 services and V4 services described by schema.json."""

from __future__ import annotations

import base64
import calendar
import math
import re
import secrets
import sys
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from urllib.parse import quote, unquote, urlencode
from xml.sax.saxutils import escape, quoteattr

from . import common
from . import odata_filter as of

ROOT = "/sap/opu/odata/sap/"
CATALOG = "/sap/opu/odata/iwfnd/catalogservice;v=2/"
NS_EDMX_V2 = "http://schemas.microsoft.com/ado/2007/06/edmx"
NS_EDM_V2 = "http://schemas.microsoft.com/ado/2008/09/edm"
NS_M = "http://schemas.microsoft.com/ado/2007/08/dataservices/metadata"
NS_D = "http://schemas.microsoft.com/ado/2007/08/dataservices"
NS_SAP = "http://www.sap.com/Protocols/SAPData"
NS_ATOM = "http://www.w3.org/2005/Atom"
NS_APP = "http://www.w3.org/2007/app"
NS_EDMX_V4 = "http://docs.oasis-open.org/odata/ns/edmx"
NS_EDM_V4 = "http://docs.oasis-open.org/odata/ns/edm"

INTEGER_TYPES = {"Edm.Byte", "Edm.SByte", "Edm.Int16", "Edm.Int32", "Edm.Int64"}
FLOAT_TYPES = {"Edm.Double", "Edm.Single"}
V2_OPTIONS = {"$filter", "$select", "$orderby", "$top", "$skip", "$inlinecount", "$format",
              "$skiptoken", "$expand"}
V4_OPTIONS = {"$filter", "$select", "$orderby", "$top", "$skip", "$count", "$format",
              "$skiptoken", "$expand", "$search"}
EPOCH = datetime(1970, 1, 1)


class ODataError(Exception):
    def __init__(self, status: int, code: str, message: str, v4_code: str | None = None,
                 v4_message: str | None = None, parser: bool = False):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.v4_code = v4_code or code
        self.v4_message = v4_message or message
        self.parser = parser


def bad_request(message: str) -> ODataError:
    return ODataError(400, "/IWBEP/CM_MGW_RT/022", message)


def not_found(segment: str) -> ODataError:
    return ODataError(404, "005056A509B11EE1B9A8FEC11C21D78E", f"Resource not found for the segment '{segment}'.",
                      "/IWCOR/CX_OD_URI_NOT_MATCHING/005056A509B11EE38DCB75E2A43B5206",
                      f"Resource not found for segment '{segment}'", parser=True)


def filter_error(message: str) -> ODataError:
    return ODataError(400, "005056A509B11EE1BB8AF4A65EC3CA20", message,
                      "/IWCOR/CX_OD_EXPR_PARSER_ERROR/005056A509B11EE1BB8AF4A65EC3CA20", parser=True)


SINGLE_ENTITY_OPTIONS = ("$orderby", "$skip", "$top", "$skiptoken", "$inlinecount")
DATE_LITERAL = re.compile(rb'"/Date\((-?\d+(?:[+-]\d{4})?)\)/"')


def _ms(value: datetime) -> int:
    if value.tzinfo is not None:
        value = value.astimezone(timezone.utc).replace(tzinfo=None)
    return calendar.timegm(value.timetuple()) * 1000 + value.microsecond // 1000


def _duration(value: timedelta) -> str:
    total = int(value.total_seconds())
    hours, rest = divmod(total, 3600)
    minutes, seconds = divmod(rest, 60)
    return f"PT{hours:02d}H{minutes:02d}M{seconds:02d}S"


def _time_of_day(value: timedelta) -> str:
    total = int(value.total_seconds())
    hours, rest = divmod(total, 3600)
    minutes, seconds = divmod(rest, 60)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}"


def _decimal_text(value: Decimal, scale) -> str:
    if scale is not None and isinstance(scale, int):
        return format(value, f".{scale}f")
    return format(value, "f")


def _double_text(value: float) -> str:
    if math.isnan(value):
        return "NaN"
    if math.isinf(value):
        return "INF" if value > 0 else "-INF"
    return repr(value)


class Property:
    def __init__(self, name: str, spec: dict, index: int, version: int, is_key: bool):
        self.name = name
        self.index = index
        self.is_key = is_key
        self.display_format = spec.get("displayFormat")
        self.precision = spec.get("precision")
        self.scale = spec.get("scale")
        self.max_length = spec.get("maxLength")
        self.label = spec.get("label")
        self.unit = spec.get("unit")
        self.nullable = spec.get("nullable", not is_key)
        self.type = self._normalize(spec.get("type", "Edm.String"), version)
        self.kind = self._kind()

    def _normalize(self, edm_type: str, version: int) -> str:
        if version >= 4:
            if edm_type == "Edm.DateTime":
                return "Edm.Date" if self.display_format == "Date" else "Edm.DateTimeOffset"
            if edm_type == "Edm.Time":
                return "Edm.TimeOfDay"
            return edm_type
        if edm_type == "Edm.Date":
            self.display_format = "Date"
            return "Edm.DateTime"
        if edm_type == "Edm.TimeOfDay":
            return "Edm.Time"
        return edm_type

    def _kind(self) -> str:
        t = self.type
        if t in INTEGER_TYPES or t in FLOAT_TYPES or t == "Edm.Decimal":
            return of.NUMBER
        return {
            "Edm.Boolean": of.BOOLEAN,
            "Edm.DateTime": of.DATETIME,
            "Edm.DateTimeOffset": of.DATETIMEOFFSET,
            "Edm.Date": of.DATE,
            "Edm.Time": of.TIME,
            "Edm.TimeOfDay": of.TIME,
            "Edm.Duration": of.TIME,
            "Edm.Guid": of.GUID,
            "Edm.Binary": of.BINARY,
        }.get(t, of.STRING)

    def parse(self, value):
        """Canonical data value (Contract 3) to the typed value used for filters and output."""
        if value is None:
            return None
        t = self.type
        if self.kind == of.STRING:
            return value if isinstance(value, str) else str(value)
        if t in INTEGER_TYPES:
            return int(value)
        if t == "Edm.Decimal":
            return Decimal(str(value))
        if t in FLOAT_TYPES:
            return float(value)
        if t == "Edm.Boolean":
            return value if isinstance(value, bool) else str(value).lower() == "true"
        if t == "Edm.DateTime":
            return common.parse_datetime(value).replace(tzinfo=None)
        if t == "Edm.DateTimeOffset":
            return common.parse_datetime(value)
        if t == "Edm.Date":
            return common.parse_date(value)
        if self.kind == of.TIME:
            text = str(value)
            return of.parse_duration(text) if text.startswith(("P", "-P")) else of.parse_time_of_day(text)
        if t == "Edm.Guid":
            return str(value).lower()
        return str(value)

    def v2_json(self, value):
        if value is None:
            return None
        t = self.type
        if t == "Edm.DateTime":
            return f"/Date({_ms(value)})/"
        if t == "Edm.DateTimeOffset":
            return f"/Date({_ms(value)}+0000)/"
        if t == "Edm.Decimal":
            return _decimal_text(value, self.scale)
        if t == "Edm.Int64":
            return str(value)
        if t in FLOAT_TYPES:
            return _double_text(value)
        if self.kind == of.TIME:
            return _duration(value)
        return value

    def v4_json(self, value, ieee754: bool = False):
        if value is None:
            return None
        t = self.type
        if ieee754 and t == "Edm.Decimal":
            return _decimal_text(value, self.scale)
        if ieee754 and t == "Edm.Int64":
            return str(value)
        if t == "Edm.DateTimeOffset":
            return value.strftime("%Y-%m-%dT%H:%M:%S") + "Z"
        if t == "Edm.Date":
            return value.isoformat()
        if t == "Edm.Decimal":
            return int(value) if value == value.to_integral_value() and not self.scale else float(value)
        if t in FLOAT_TYPES:
            return value if math.isfinite(value) else _double_text(value)
        if t == "Edm.TimeOfDay":
            return _time_of_day(value)
        if t == "Edm.Duration":
            return _duration(value)
        return value

    def xml_text(self, value) -> str:
        t = self.type
        if t == "Edm.DateTime":
            return value.strftime("%Y-%m-%dT%H:%M:%S")
        if t == "Edm.DateTimeOffset":
            return value.strftime("%Y-%m-%dT%H:%M:%S") + "Z"
        if t == "Edm.Decimal":
            return _decimal_text(value, self.scale)
        if t in FLOAT_TYPES:
            return _double_text(value)
        if t == "Edm.Boolean":
            return "true" if value else "false"
        if self.kind == of.TIME:
            return _duration(value)
        return str(value)

    def key_literal(self, value, version: int) -> str:
        t = self.type
        if self.kind == of.STRING:
            return "'" + quote(value.replace("'", "''"), safe="") + "'"
        if version >= 4:
            if t == "Edm.DateTimeOffset":
                return self.v4_json(value)
            if t == "Edm.Date":
                return value.isoformat()
            if t == "Edm.Decimal":
                return _decimal_text(value, self.scale)
            if t == "Edm.Boolean":
                return "true" if value else "false"
            return str(value)
        if t == "Edm.Guid":
            return f"guid'{value}'"
        if t == "Edm.DateTime":
            return f"datetime'{value.strftime('%Y-%m-%dT%H:%M:%S')}'"
        if t == "Edm.DateTimeOffset":
            return f"datetimeoffset'{value.strftime('%Y-%m-%dT%H:%M:%S')}Z'"
        if t == "Edm.Time":
            return f"time'{_duration(value)}'"
        if t == "Edm.Int64":
            return f"{value}L"
        if t == "Edm.Decimal":
            return f"{_decimal_text(value, self.scale)}M"
        if t == "Edm.Boolean":
            return "true" if value else "false"
        if t in FLOAT_TYPES:
            return f"{_double_text(value)}D"
        return str(value)

    def metadata_attributes(self, version: int) -> str:
        attrs = [("Name", self.name), ("Type", self.type)]
        if not self.nullable:
            attrs.append(("Nullable", "false"))
        if self.max_length is not None:
            attrs.append(("MaxLength", str(self.max_length)))
        if self.type in ("Edm.DateTime", "Edm.DateTimeOffset", "Edm.Time", "Edm.TimeOfDay"):
            attrs.append(("Precision", str(self.precision if self.precision is not None
                                           else (7 if self.type == "Edm.DateTimeOffset" else 0))))
        elif self.precision is not None:
            attrs.append(("Precision", str(self.precision)))
        if self.scale is not None:
            attrs.append(("Scale", str(self.scale)))
        if version < 4:
            if self.unit:
                attrs.append(("sap:unit", self.unit))
            if self.display_format:
                attrs.append(("sap:display-format", self.display_format))
            attrs.append(("sap:label", self.label or self.name))
            if self.is_key:
                attrs.append(("sap:creatable", "false"))
            attrs.append(("sap:updatable", "false"))
        return " ".join(f"{name}={quoteattr(value)}" for name, value in attrs)


class EntitySet:
    def __init__(self, service: "Service", name: str, spec: dict, records: list[dict]):
        self.service = service
        self.name = name
        self.label = spec.get("label")
        self.type_name = spec.get("entityType") or f"{name}Type"
        self.qualified_type = f"{service.namespace}.{self.type_name}"
        keys = spec.get("keys") or []
        props_spec = spec.get("properties") or {}
        for key in keys:
            if key not in props_spec:
                raise common.DataError(f"{service.name}/{name}: key {key} is not a property")
        self.properties = [Property(prop_name, prop_spec or {}, i, service.version, prop_name in keys)
                           for i, (prop_name, prop_spec) in enumerate(props_spec.items())]
        self.by_name = {p.name: p for p in self.properties}
        self.keys = [self.by_name[k] for k in keys]
        self.filter_props = {p.name: (p.index, p.kind) for p in self.properties}
        intern = common.Interner()
        rows = []
        for record in records:
            rows.append(tuple(intern(p.parse(record.get(p.name))) for p in self.properties))
        key_index = [p.index for p in self.keys]
        if key_index:
            rows.sort(key=lambda row: tuple((0, "") if row[i] is None else (1, row[i]) for i in key_index))
        self.rows = rows
        self.index = {}
        for i, row in enumerate(rows):
            self.index.setdefault(tuple(row[k] for k in key_index), i)

    def key_predicate(self, row, version: int) -> str:
        if len(self.keys) == 1:
            return self.keys[0].key_literal(row[self.keys[0].index], version)
        return ",".join(f"{p.name}={p.key_literal(row[p.index], version)}" for p in self.keys)


class Service:
    def __init__(self, name: str, spec: dict, data_dir: Path):
        self.name = name
        self.base, _, matrix = name.partition(";")
        self.service_version = matrix.partition("v=")[2] or "0001"
        self.version = int(spec.get("version", 2))
        self.namespace = spec.get("namespace") or self.base
        self.label = spec.get("label") or name
        self.entity_sets: dict[str, EntitySet] = {}
        for set_name, set_spec in (spec.get("entitySets") or {}).items():
            records = common.read_jsonl(data_dir / f"{name}__{set_name}.jsonl")
            self.entity_sets[set_name] = EntitySet(self, set_name, set_spec or {}, records)


class SapApp(common.App):
    server_header = "SAP NetWeaver Application Server"

    def __init__(self, data_dir: Path, page_size: int = 5000, user: str = "TRAMA_DEMO",
                 password: str = "demo-secret", client: str = "100", sid: str = "S4H"):
        self.page_size = page_size
        self.user = user.upper()
        self.password = password
        self.client = client
        self.sid = sid
        schema = common.read_json(Path(data_dir) / "schema.json")
        services = [Service(name, spec or {}, Path(data_dir))
                    for name, spec in (schema.get("services") or {}).items()]
        self.services = {service.base.upper(): service for service in services}
        self.loaded_at = datetime.now(timezone.utc)
        self.etag = 'W/"' + self.loaded_at.strftime("%Y%m%d%H%M%S") + '"'
        self.cache = common.LruCache(64)
        self.csrf_token = base64.b64encode(secrets.token_bytes(18)).decode()

    # -- entry point ------------------------------------------------------------------

    def handle(self, req: common.Request) -> common.Response:
        resp = self.serve(req)
        resp.headers.append(("sap-server", "true"))
        return resp

    def serve(self, req: common.Request) -> common.Response:
        lowered = req.raw_path.lower()
        on_root = lowered.startswith(ROOT) or lowered == ROOT.rstrip("/")
        on_catalog = lowered.startswith(CATALOG) or lowered == CATALOG.rstrip("/")
        if not (on_root or on_catalog):
            return self.icf_page(404, "Not Found", "The requested resource does not exist.")
        problem = self.check_logon(req)
        if problem:
            return problem
        extra = []
        if (req.header("X-CSRF-Token") or "").lower() == "fetch":
            extra.append(("x-csrf-token", self.csrf_token))
        if req.method not in ("GET", "HEAD"):
            if req.header("X-CSRF-Token") != self.csrf_token:
                return common.Response(403, "CSRF token validation failed", "text/plain; charset=utf-8",
                                       [("x-csrf-token", "Required")])
        if on_catalog:
            service, rest = self.catalog_service(), req.raw_path[len(CATALOG):]
        else:
            rest = req.raw_path[len(ROOT):]
            service_segment, _, rest = rest.partition("/")
            service_name, _, matrix = unquote(service_segment).partition(";")
            if not service_name:
                return self.icf_page(403, "Forbidden", "Access to the requested resource is not allowed.")
            service = self.services.get(service_name.upper())
            if service is None:
                version = matrix.partition("v=")[2] or "0001"
                error = ODataError(403, "/IWFND/MED/170",
                                   f"No service found for namespace '', name '{service_name}', "
                                   f"version '{version}'")
                return self.error_response(req, error, None, extra, (service_name, version))
        try:
            if req.method not in ("GET", "HEAD"):
                raise ODataError(405, "/IWBEP/CM_MGW_RT/105", f"Method '{req.method}' not allowed")
            resp = self.route(req, service, rest)
        except ODataError as error:
            return self.error_response(req, error, service, extra)
        resp.headers.extend(extra)
        return resp

    def check_logon(self, req: common.Request) -> common.Response | None:
        client = req.arg("sap-client") or req.header("sap-client") or self.client
        auth = req.header("Authorization") or ""
        user = password = None
        if auth[:6].lower() == "basic ":
            try:
                user, _, password = base64.b64decode(auth[6:].strip()).decode("utf-8").partition(":")
            except (ValueError, UnicodeDecodeError):
                user = None
        if client == self.client and user and user.upper() == self.user and password == self.password:
            return None
        resp = self.icf_page(401, "Logon failed", "Logon failed. Check your user name and password.")
        resp.headers.append(("WWW-Authenticate",
                             f'Basic realm="SAP NetWeaver Application Server [{self.sid}/{client}]"'))
        resp.headers.append(("set-cookie", f"sap-usercontext=sap-client={client}; path=/"))
        resp.headers.append(("sap-system", self.sid))
        return resp

    @staticmethod
    def icf_page(status: int, title: str, text: str) -> common.Response:
        html = (f"<html><head><title>{escape(title)}</title></head>"
                f"<body><h2>{escape(title)}</h2><p>{escape(text)}</p></body></html>")
        return common.Response(status, html, "text/html; charset=utf-8")

    # -- routing -----------------------------------------------------------------------

    def route(self, req: common.Request, service: Service, rest: str) -> common.Response:
        segments = [unquote(s) for s in rest.split("/")] if rest else []
        while segments and segments[-1] == "":
            segments.pop()
        self.check_options(req, service)
        if not segments:
            return self.service_document(req, service)
        head = segments[0]
        if head == "$metadata":
            if len(segments) > 1:
                raise not_found(segments[1])
            return self.metadata(req, service)
        if head == "$batch":
            raise ODataError(405, "/IWBEP/CM_MGW_RT/105", "Method 'GET' not allowed for $batch")
        match = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)(?:\((.*)\))?", head, re.S)
        if not match or match.group(1) not in service.entity_sets:
            raise not_found(match.group(1) if match else head)
        es = service.entity_sets[match.group(1)]
        tail = segments[1:]
        if match.group(2) is None:
            if tail == ["$count"]:
                return self.count(req, es)
            if tail:
                raise not_found(tail[0])
            return self.collection(req, es)
        if service.version < 4 and any(name in SINGLE_ENTITY_OPTIONS for name, _ in req.query):
            raise ODataError(400, "005056A509B11EE1B9A8FEC11C23378E",
                             "System query options '$orderby,$skip,$top,$skiptoken,$inlinecount' are not "
                             "allowed in the requested URI", parser=True)
        row = self.find(es, match.group(2))
        if not tail:
            return self.entry(req, es, row)
        prop = es.by_name.get(tail[0])
        if prop is None or len(tail) > 2 or (len(tail) == 2 and tail[1] != "$value"):
            raise not_found(tail[-1])
        return self.property_value(req, es, row, prop, raw=len(tail) == 2)

    def check_options(self, req: common.Request, service: Service) -> None:
        allowed = V4_OPTIONS if service.version >= 4 else V2_OPTIONS
        for name, _ in req.query:
            if name.startswith("$") and name not in allowed:
                raise bad_request(f"System query option '{name}' is not supported")

    def wants_json(self, req: common.Request, service: Service | None) -> bool:
        fmt = (req.arg("$format") or "").strip().lower()
        if fmt:
            return fmt == "json" or fmt.startswith("application/json")
        if service is not None and service.version >= 4:
            return True
        return "application/json" in (req.header("Accept") or "").lower()

    def check_format(self, req: common.Request, service: Service) -> bool:
        fmt = (req.arg("$format") or "").strip().lower()
        if fmt and fmt not in ("json", "xml", "atom") and not fmt.startswith("application/json"):
            raise ODataError(400, "/IWBEP/CM_MGW_RT/003", f"Format '{req.arg('$format')}' is not supported")
        if service.version >= 4 and fmt in ("xml", "atom"):
            raise ODataError(406, "/IWBEP/CM_V4_RT/041", "The requested format is not supported")
        return self.wants_json(req, service)

    def service_url(self, req: common.Request, service: Service) -> str:
        if service.name == "CATALOGSERVICE":
            return f"{req.base_url}/sap/opu/odata/IWFND/CATALOGSERVICE;v=2/"
        return f"{req.base_url}{ROOT}{service.name}/"

    # -- service document and metadata -------------------------------------------------

    def service_document(self, req, service: Service) -> common.Response:
        as_json = self.check_format(req, service)
        if service.version >= 4:
            body = {"@odata.context": "$metadata", "@odata.metadataEtag": self.etag,
                    "value": [{"name": n, "url": n} for n in service.entity_sets]}
            return self.v4_json(body)
        if as_json:
            return self.v2_json({"d": {"EntitySets": list(service.entity_sets)}})
        url = self.service_url(req, service)
        parts = [
            '<?xml version="1.0" encoding="utf-8"?>',
            f'<app:service xml:lang="en" xml:base={quoteattr(url)} xmlns:app="{NS_APP}" '
            f'xmlns:atom="{NS_ATOM}" xmlns:sap="{NS_SAP}">',
            '<app:workspace><atom:title type="text">Data</atom:title>',
        ]
        for es in service.entity_sets.values():
            parts.append(f'<app:collection sap:creatable="false" sap:updatable="false" '
                         f'sap:deletable="false" sap:content-version="1" href={quoteattr(es.name)}>'
                         f'<atom:title type="text">{escape(es.name)}</atom:title>'
                         f'<sap:member-title>{escape(es.label or es.name)}</sap:member-title>'
                         '</app:collection>')
        parts.append("</app:workspace>")
        parts.append(f'<atom:link rel="self" href={quoteattr(url)}/>')
        parts.append(f'<atom:link rel="latest-version" href={quoteattr(url)}/>')
        parts.append("</app:service>")
        return common.Response(200, "".join(parts), "application/atomsvc+xml; charset=utf-8",
                               [("dataserviceversion", "1.0")])

    def metadata(self, req, service: Service) -> common.Response:
        if service.version >= 4:
            return common.Response(200, self.metadata_v4(service), "application/xml",
                                   [("OData-Version", "4.0"), ("ETag", self.etag)])
        url = self.service_url(req, service) + "$metadata"
        lines = [
            '<?xml version="1.0" encoding="utf-8"?>',
            f'<edmx:Edmx Version="1.0" xmlns:edmx="{NS_EDMX_V2}" xmlns:m="{NS_M}" xmlns:sap="{NS_SAP}">',
            ' <edmx:DataServices m:DataServiceVersion="2.0">',
            f'  <Schema Namespace={quoteattr(service.namespace)} xml:lang="en" sap:schema-version="1" '
            f'xmlns="{NS_EDM_V2}">',
        ]
        for es in service.entity_sets.values():
            label = f" sap:label={quoteattr(es.label)}" if es.label else ""
            lines.append(f'   <EntityType Name={quoteattr(es.type_name)}{label} sap:content-version="1">')
            lines.append("    <Key>")
            lines.extend(f"     <PropertyRef Name={quoteattr(k.name)}/>" for k in es.keys)
            lines.append("    </Key>")
            lines.extend(f"    <Property {p.metadata_attributes(2)}/>" for p in es.properties)
            lines.append("   </EntityType>")
        lines.append(f'   <EntityContainer Name={quoteattr(service.base + "_Entities")} '
                     'm:IsDefaultEntityContainer="true" sap:supported-formats="atom json xlsx">')
        for es in service.entity_sets.values():
            lines.append(f'    <EntitySet Name={quoteattr(es.name)} EntityType={quoteattr(es.qualified_type)} '
                         'sap:creatable="false" sap:updatable="false" sap:deletable="false" '
                         'sap:content-version="1"/>')
        lines.append("   </EntityContainer>")
        lines.append(f'   <atom:link rel="self" href={quoteattr(url)} xmlns:atom="{NS_ATOM}"/>')
        lines.append(f'   <atom:link rel="latest-version" href={quoteattr(url)} xmlns:atom="{NS_ATOM}"/>')
        lines.append("  </Schema>")
        lines.append(" </edmx:DataServices>")
        lines.append("</edmx:Edmx>")
        return common.Response(200, "\n".join(lines) + "\n", "application/xml",
                               [("dataserviceversion", "2.0"),
                                ("last-modified", self.loaded_at.strftime("%a, %d %b %Y %H:%M:%S GMT"))])

    def metadata_v4(self, service: Service) -> str:
        lines = [
            '<?xml version="1.0" encoding="utf-8"?>',
            f'<edmx:Edmx Version="4.0" xmlns:edmx="{NS_EDMX_V4}">',
            ' <edmx:Reference Uri="https://sap.github.io/odata-vocabularies/vocabularies/Common.xml">',
            '  <edmx:Include Namespace="com.sap.vocabularies.Common.v1" Alias="SAP__common"/>',
            " </edmx:Reference>",
            " <edmx:DataServices>",
            f'  <Schema Namespace={quoteattr(service.namespace)} Alias="SAP__self" xmlns="{NS_EDM_V4}">',
        ]
        for es in service.entity_sets.values():
            lines.append(f"   <EntityType Name={quoteattr(es.type_name)}>")
            lines.append("    <Key>")
            lines.extend(f"     <PropertyRef Name={quoteattr(k.name)}/>" for k in es.keys)
            lines.append("    </Key>")
            lines.extend(f"    <Property {p.metadata_attributes(4)}/>" for p in es.properties)
            lines.append("   </EntityType>")
        lines.append('   <EntityContainer Name="Container">')
        for es in service.entity_sets.values():
            lines.append(f"    <EntitySet Name={quoteattr(es.name)} "
                         f"EntityType={quoteattr('SAP__self.' + es.type_name)}/>")
        lines.append("   </EntityContainer>")
        for es in service.entity_sets.values():
            for p in es.properties:
                if p.label:
                    lines.append(f"   <Annotations Target={quoteattr(f'SAP__self.{es.type_name}/{p.name}')}>")
                    lines.append(f'    <Annotation Term="SAP__common.Label" String={quoteattr(p.label)}/>')
                    lines.append("   </Annotations>")
        lines.append("  </Schema>")
        lines.append(" </edmx:DataServices>")
        lines.append("</edmx:Edmx>")
        return "\n".join(lines) + "\n"

    # -- entity sets ---------------------------------------------------------------------

    def parse_select(self, req, es: EntitySet) -> list[Property]:
        text = req.arg("$select")
        if text is None or not text.strip() or text.strip() == "*":
            return es.properties
        chosen = set()
        for item in text.split(","):
            name = item.strip()
            if name == "*":
                return es.properties
            if name not in es.by_name:
                raise bad_request(f"Property '{name}' not found in type '{es.qualified_type}'")
            chosen.add(name)
        return [p for p in es.properties if p.name in chosen]

    def parse_orderby(self, text: str, es: EntitySet):
        keys = []
        for item in text.split(","):
            words = item.split()
            if not words:
                raise bad_request(f"Invalid $orderby expression '{text}'")
            prop = es.by_name.get(words[0])
            if prop is None:
                raise bad_request(f"Property '{words[0]}' not found in type '{es.qualified_type}'")
            if len(words) > 2 or (len(words) == 2 and words[1] not in ("asc", "desc")):
                raise bad_request(f"Invalid $orderby expression '{text}'")
            descending = len(words) == 2 and words[1] == "desc"
            keys.append((lambda row, i=prop.index: row[i], descending, not descending))
        return keys

    def matching_rows(self, req, es: EntitySet) -> list[int]:
        filter_text = (req.arg("$filter") or "").strip()
        orderby_text = (req.arg("$orderby") or "").strip()
        cache_key = (id(es), filter_text, orderby_text)
        cached = self.cache.get(cache_key)
        if cached is not None:
            return cached
        rows = es.rows
        if filter_text:
            if es.service.version < 4:
                unquoted = re.sub(r"'(?:[^']|'')*'", "''", filter_text)
                unsupported = re.search(r"\b(toupper|tolower)\s*\(", unquoted)
                if unsupported:
                    raise ODataError(400, "/IWBEP/CM_MGW_EXPR/000",
                                     f"Function {unsupported.group(1)} is not supported")
            try:
                predicate = of.compile_filter(filter_text, es.filter_props, es.service.version,
                                              es.qualified_type)
            except of.FilterError as error:
                raise filter_error(str(error)) from None
            try:
                indices = [i for i, row in enumerate(rows) if predicate(row)]
            except (TypeError, ArithmeticError) as error:
                raise filter_error(f"Invalid filter expression: {error}") from None
        else:
            indices = list(range(len(rows)))
        if orderby_text:
            common.sort_rows(indices, rows, self.parse_orderby(orderby_text, es))
        self.cache.put(cache_key, indices)
        return indices

    @staticmethod
    def int_option(req, name: str) -> int | None:
        text = req.arg(name)
        if text is None:
            return None
        if not text.strip().isdigit():
            raise bad_request(f"Invalid value '{text}' for system query option {name}")
        return int(text)

    def collection(self, req, es: EntitySet) -> common.Response:
        service = es.service
        as_json = self.check_format(req, service)
        select = self.parse_select(req, es)
        if req.arg("$expand"):
            raise bad_request(f"Navigation property '{req.arg('$expand')}' not found in type "
                              f"'{es.qualified_type}'")
        top = self.int_option(req, "$top")
        skip = self.int_option(req, "$skip") or 0
        token = self.int_option(req, "$skiptoken") or 0
        count = self.count_requested(req, service)
        indices = self.matching_rows(req, es)
        total = len(indices)
        start = skip + token
        if service.version >= 4:
            wanted = None if top is None else max(top - token, 0)
        else:
            wanted = top
        size = self.page_size if wanted is None else min(wanted, self.page_size)
        page = indices[start:start + size]
        more = start + len(page) < total and (wanted is None or len(page) < wanted)
        next_link = None
        if more and page:
            if service.version >= 4:
                next_link = self.next_link(req, es, token + len(page), None)
            else:
                next_link = self.next_link(req, es, start + len(page),
                                           None if wanted is None else wanted - len(page))
        if service.version >= 4:
            return self.v4_collection(req, es, page, select, total if count else None, next_link)
        if not as_json:
            return self.atom_feed(req, es, page, select, total if count else None, next_link)
        base = self.service_url(req, service)
        results = [self.v2_entry(es, es.rows[i], select, base) for i in page]
        d = {}
        if count:
            d["__count"] = str(total)
        d["results"] = results
        if next_link:
            d["__next"] = next_link
        return self.v2_json({"d": d})

    def count_requested(self, req, service: Service) -> bool:
        if service.version >= 4:
            value = req.arg("$count")
            if value is not None and value not in ("true", "false"):
                raise bad_request(f"Invalid value '{value}' for system query option $count")
            return value == "true"
        value = req.arg("$inlinecount")
        if value is not None and value not in ("allpages", "none"):
            raise bad_request(f"Invalid value '{value}' for system query option $inlinecount")
        return value == "allpages"

    def next_link(self, req, es: EntitySet, token: int, remaining: int | None) -> str:
        """V4 keeps every option; V2 drops $skip and $top and asks for the remaining $top."""
        if es.service.version >= 4:
            pairs = [(k, v) for k, v in req.query if k != "$skiptoken"]
        else:
            pairs = [(k, v) for k, v in req.query if k not in ("$skiptoken", "$skip", "$top")]
            if remaining is not None:
                pairs.append(("$top", str(remaining)))
        pairs.append(("$skiptoken", str(token)))
        query = urlencode(pairs, quote_via=quote, safe="$'(),:")
        if es.service.version >= 4:
            return f"{es.name}?{query}"
        return f"{self.service_url(req, es.service)}{es.name}?{query}"

    def count(self, req, es: EntitySet) -> common.Response:
        total = len(self.matching_rows(req, es))
        headers = [("OData-Version", "4.0")] if es.service.version >= 4 else [("dataserviceversion", "2.0")]
        return common.Response(200, str(total), "text/plain; charset=utf-8", headers)

    def find(self, es: EntitySet, predicate: str):
        parts = _split_key(predicate)
        version = es.service.version
        values = {}
        if len(parts) == 1 and "=" not in parts[0].split("'")[0] and len(es.keys) == 1:
            values[es.keys[0].name] = parts[0]
        else:
            for part in parts:
                name, sep, literal = part.partition("=")
                if not sep or name.strip() not in es.by_name:
                    raise bad_request(f"Invalid key predicate '({predicate})'")
                values[name.strip()] = literal.strip()
        if set(values) != {k.name for k in es.keys}:
            raise bad_request(f"Invalid key predicate '({predicate})'")
        key = []
        for prop in es.keys:
            try:
                kind, value = of.parse_key_literal(values[prop.name], version)
            except (of.FilterError, ValueError):
                raise bad_request(f"Invalid key predicate '({predicate})'") from None
            if kind == of.NUMBER and prop.kind == of.NUMBER:
                value = prop.parse(value)
            elif kind == of.DATETIMEOFFSET and prop.type == "Edm.DateTime":
                value = value.replace(tzinfo=None)
            elif kind != prop.kind:
                raise bad_request(f"Invalid key predicate '({predicate})'")
            key.append(value)
        index = es.index.get(tuple(key))
        if index is None:
            raise ODataError(404, "/IWBEP/CM_MGW_RT/020", f"Resource not found for segment '{es.type_name}'",
                             "/IWBEP/CM_V4S_RUN/000", f"Resource not found for entity '{es.type_name}'")
        return es.rows[index]

    def entry(self, req, es: EntitySet, row) -> common.Response:
        service = es.service
        as_json = self.check_format(req, service)
        select = self.parse_select(req, es)
        if service.version >= 4:
            ieee754 = self.ieee754(req)
            body = {"@odata.context": f"$metadata#{es.name}/$entity",
                    "@odata.metadataEtag": self.etag}
            body.update(self.v4_entry(row, select, ieee754))
            return self.v4_json(body, ieee754)
        base = self.service_url(req, service)
        if not as_json:
            xml = ['<?xml version="1.0" encoding="utf-8"?>',
                   self.atom_entry(es, row, select, base, root=True)]
            return common.Response(200, "".join(xml), "application/atom+xml; type=entry; charset=utf-8",
                                   [("dataserviceversion", "2.0")])
        return self.v2_json({"d": self.v2_entry(es, row, select, base)})

    def property_value(self, req, es: EntitySet, row, prop: Property, raw: bool) -> common.Response:
        value = row[prop.index]
        if raw:
            text = "" if value is None else prop.xml_text(value)
            return common.Response(200, text, "text/plain; charset=utf-8")
        if es.service.version >= 4:
            ieee754 = self.ieee754(req)
            return self.v4_json({"@odata.context": f"$metadata#{es.name}/{prop.name}",
                                 "value": prop.v4_json(value, ieee754)}, ieee754)
        return self.v2_json({"d": {prop.name: prop.v2_json(value)}})

    # -- wire formats ----------------------------------------------------------------------

    def v2_entry(self, es: EntitySet, row, select, base: str) -> dict:
        uri = f"{base}{es.name}({es.key_predicate(row, 2)})"
        entry = {"__metadata": {"id": uri, "uri": uri, "type": es.qualified_type}}
        for prop in select:
            entry[prop.name] = prop.v2_json(row[prop.index])
        return entry

    @staticmethod
    def v4_entry(row, select, ieee754: bool = False) -> dict:
        return {prop.name: prop.v4_json(row[prop.index], ieee754) for prop in select}

    @staticmethod
    def ieee754(req) -> bool:
        requested = f"{req.header('Accept') or ''};{req.arg('$format') or ''}".replace(" ", "").lower()
        return "ieee754compatible=true" in requested

    def v4_collection(self, req, es: EntitySet, page, select, total, next_link) -> common.Response:
        context = f"$metadata#{es.name}"
        if req.arg("$select") and select is not es.properties:
            context += "(" + ",".join(p.name for p in select) + ")"
        ieee754 = self.ieee754(req)
        body = {"@odata.context": context, "@odata.metadataEtag": self.etag}
        if total is not None:
            body["@odata.count"] = str(total) if ieee754 else total
        body["value"] = [self.v4_entry(es.rows[i], select, ieee754) for i in page]
        if next_link:
            body["@odata.nextLink"] = next_link
        return self.v4_json(body, ieee754)

    def atom_entry(self, es: EntitySet, row, select, base: str, root: bool = False) -> str:
        path = f"{es.name}({es.key_predicate(row, 2)})"
        ns = (f' xml:base={quoteattr(base)} xmlns="{NS_ATOM}" xmlns:m="{NS_M}" xmlns:d="{NS_D}"'
              if root else "")
        props = []
        for prop in select:
            value = row[prop.index]
            if value is None:
                props.append(f'<d:{prop.name} m:null="true"/>')
            else:
                props.append(f"<d:{prop.name}>{escape(prop.xml_text(value))}</d:{prop.name}>")
        updated = self.loaded_at.strftime("%Y-%m-%dT%H:%M:%SZ")
        return (f"<entry{ns}><id>{escape(base + path)}</id>"
                f'<title type="text">{escape(path)}</title><updated>{updated}</updated>'
                f'<category term={quoteattr(es.qualified_type)} '
                'scheme="http://schemas.microsoft.com/ado/2007/08/dataservices/scheme"/>'
                f'<link href={quoteattr(path)} rel="self" title={quoteattr(es.type_name)}/>'
                f'<content type="application/xml"><m:properties>{"".join(props)}</m:properties></content>'
                "</entry>")

    def atom_feed(self, req, es: EntitySet, page, select, total, next_link) -> common.Response:
        base = self.service_url(req, es.service)
        updated = self.loaded_at.strftime("%Y-%m-%dT%H:%M:%SZ")
        parts = ['<?xml version="1.0" encoding="utf-8"?>',
                 f'<feed xml:base={quoteattr(base)} xmlns="{NS_ATOM}" xmlns:m="{NS_M}" xmlns:d="{NS_D}">',
                 f"<id>{escape(base + es.name)}</id>",
                 f'<title type="text">{escape(es.name)}</title><updated>{updated}</updated>',
                 "<author><name/></author>",
                 f'<link href={quoteattr(es.name)} rel="self" title={quoteattr(es.name)}/>']
        if total is not None:
            parts.append(f"<m:count>{total}</m:count>")
        parts.extend(self.atom_entry(es, es.rows[i], select, base) for i in page)
        if next_link:
            parts.append(f'<link href={quoteattr(next_link)} rel="next"/>')
        parts.append("</feed>")
        return common.Response(200, "".join(parts), "application/atom+xml; type=feed; charset=utf-8",
                               [("dataserviceversion", "2.0")])

    @staticmethod
    def v2_json(body) -> common.Response:
        resp = common.json_response(200, body, [("dataserviceversion", "2.0")], "application/json; charset=utf-8")
        resp.body = DATE_LITERAL.sub(rb'"\\/Date(\1)\\/"', resp.body)
        return resp

    @staticmethod
    def v4_json(body, ieee754: bool = False) -> common.Response:
        content_type = "application/json; odata.metadata=minimal; "
        if ieee754:
            content_type += "IEEE754Compatible=true; "
        return common.json_response(200, body, [("OData-Version", "4.0")], content_type + "charset=utf-8")

    # -- errors ----------------------------------------------------------------------------

    def error_response(self, req, error: ODataError, service: Service | None, extra,
                       requested: tuple[str, str] | None = None) -> common.Response:
        version = service.version if service is not None else 2
        if requested is not None:
            service_id, service_version = requested
        else:
            service_id = service.base if service is not None else ""
            service_version = service.service_version if service is not None else "0001"
        now = datetime.now(timezone.utc)
        transaction = uuid.uuid4().hex.upper()
        timestamp = now.strftime("%Y%m%d%H%M%S.") + f"{now.microsecond:06d}0"
        if version >= 4:
            body = {"error": {"code": error.v4_code, "message": error.v4_message,
                              "@SAP__common.ExceptionCategory": "Client_Error"
                              if error.status < 500 else "Server_Error"}}
            return common.json_response(error.status, body, [("OData-Version", "4.0")] + extra,
                                        "application/json; charset=utf-8")
        inner = {
            "application": {"component_id": "", "service_namespace": "/SAP/",
                            "service_id": service_id, "service_version": service_version},
            "transactionid": transaction,
            "timestamp": timestamp,
            "Error_Resolution": {
                "SAP_Transaction": "For backend administrators: use ADT feed reader \"SAP Gateway Error "
                                   "Log\" or run transaction /IWFND/ERROR_LOG on SAP Gateway hub system "
                                   "and search for entries with the timestamp above for more details",
                "SAP_Note": "See SAP Note 1797736 for error analysis "
                            "(https://service.sap.com/sap/support/notes/1797736)",
            },
            "errordetails": [],
        }
        if error.parser:
            del inner["application"], inner["errordetails"]
        if self.wants_json(req, service):
            body = {"error": {"code": error.code, "message": {"lang": "en", "value": error.message},
                              "innererror": inner}}
            return common.json_response(error.status, body, [("dataserviceversion", "1.0")] + extra,
                                        "application/json; charset=utf-8")
        xml = ('<?xml version="1.0" encoding="utf-8"?>'
               f'<error xmlns="{NS_M}"><code>{escape(error.code)}</code>'
               f'<message xml:lang="en">{escape(error.message)}</message>'
               f"<innererror><transactionid>{transaction}</transactionid>"
               f"<timestamp>{timestamp}</timestamp></innererror></error>")
        return common.Response(error.status, xml, "application/xml; charset=utf-8",
                               [("dataserviceversion", "1.0")] + extra)

    def internal_error(self, req) -> common.Response:
        return self.error_response(req, ODataError(500, "/IWBEP/CM_MGW_RT/004", "Internal server error"),
                                   None, [("sap-server", "true")])

    # -- catalog -----------------------------------------------------------------------------

    def catalog_service(self) -> Service:
        if getattr(self, "_catalog", None) is None:
            spec = {"version": 2, "namespace": "CATALOGSERVICE", "entitySets": {"ServiceCollection": {
                "entityType": "Service", "keys": ["ID"], "properties": {
                    "ID": {"type": "Edm.String", "maxLength": 40},
                    "Description": {"type": "Edm.String"},
                    "Title": {"type": "Edm.String"},
                    "Author": {"type": "Edm.String"},
                    "TechnicalServiceVersion": {"type": "Edm.Int16"},
                    "MetadataUrl": {"type": "Edm.String"},
                    "TechnicalServiceName": {"type": "Edm.String", "maxLength": 35},
                    "ServiceUrl": {"type": "Edm.String"},
                    "UpdatedDate": {"type": "Edm.DateTime"},
                    "ReleaseStatus": {"type": "Edm.String"},
                    "IsSapService": {"type": "Edm.Boolean"},
                }}}}
            catalog = Service.__new__(Service)
            catalog.name, catalog.base, catalog.service_version = "CATALOGSERVICE", "CATALOGSERVICE", "0002"
            catalog.version, catalog.namespace, catalog.label = 2, "CATALOGSERVICE", "Catalog"
            records = []
            for service in self.services.values():
                if service.version >= 4:
                    continue
                url = f"{ROOT}{service.name}/"
                records.append({"ID": f"{service.base}_{service.service_version}", "Description": service.label,
                                "Title": service.base, "Author": "SAP",
                                "TechnicalServiceVersion": int(service.service_version),
                                "MetadataUrl": url + "$metadata", "TechnicalServiceName": service.base,
                                "ServiceUrl": url, "UpdatedDate": self.loaded_at.isoformat(),
                                "ReleaseStatus": "", "IsSapService": True})
            set_spec = spec["entitySets"]["ServiceCollection"]
            catalog.entity_sets = {"ServiceCollection": EntitySet(catalog, "ServiceCollection", set_spec,
                                                                  records)}
            self._catalog = catalog
        return self._catalog


def _split_key(text: str) -> list[str]:
    parts, current, quoted = [], [], False
    for char in text:
        if char == "'":
            quoted = not quoted
        if char == "," and not quoted:
            parts.append("".join(current).strip())
            current = []
        else:
            current.append(char)
    parts.append("".join(current).strip())
    return parts


def build(args) -> SapApp:
    return SapApp(Path(args.data), page_size=args.page_size)


def add_arguments(parser) -> None:
    parser.add_argument("--data", required=True, help="folder with schema.json and <SERVICE>__<Set>.jsonl")
    parser.add_argument("--page-size", type=int, default=5000,
                        help="entries per page when the request has no $top (default 5000)")


if __name__ == "__main__":
    try:
        common.main("sap", 18082, build, add_arguments)
    except common.DataError as exc:
        sys.exit(f"sap: {exc}")
