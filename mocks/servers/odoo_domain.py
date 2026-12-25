"""Odoo domains in prefix notation, compiled to predicates over the loaded rows."""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta

NUMERIC = {"integer", "float", "monetary"}
TEXT = {"char", "text", "html", "selection"}
RELATIONAL = {"many2one", "one2many", "many2many"}
OPERATORS = {"=", "!=", "<>", "==", ">", ">=", "<", "<=", "=?", "in", "not in", "like", "not like",
             "ilike", "not ilike", "=like", "=ilike", "any", "not any", "child_of", "parent_of"}
OPERATORS_19 = {"not =like", "not =ilike"}
POSITIVE = {"!=": "=", "not in": "in", "not like": "like", "not ilike": "ilike", "not =like": "=like",
            "not =ilike": "=ilike", "not any": "any"}
LIKE = {"like", "ilike", "=like", "=ilike"}


class DomainError(ValueError):
    pass


def leaf_repr(leaf) -> str:
    return repr(tuple(leaf))


def like_regex(value: str, operator: str) -> re.Pattern:
    out = []
    i = 0
    while i < len(value):
        char = value[i]
        if char == "\\" and i + 1 < len(value):
            out.append(re.escape(value[i + 1]))
            i += 2
            continue
        out.append(".*" if char == "%" else "." if char == "_" else re.escape(char))
        i += 1
    body = "".join(out)
    if operator in ("like", "ilike"):
        body = f".*{body}.*"
    return re.compile(body, re.DOTALL | (re.IGNORECASE if "ilike" in operator else 0))


def text_of(value) -> str:
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, date):
        return value.isoformat()
    return str(value)


def to_datetime(value) -> datetime:
    if isinstance(value, datetime):
        return value.replace(tzinfo=None)
    parsed = datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
    if parsed.tzinfo is not None:
        parsed = (parsed - parsed.utcoffset()).replace(tzinfo=None)
    return parsed


def is_date_only(value) -> bool:
    return isinstance(value, str) and len(value.strip()) == 10


class Evaluator:
    """Compiles a domain on one model to predicate(row) -> bool.

    registry.get(name) returns a model with: name, fields {name: field}, row(id), items(),
    display_name(id), active_index (None when the model has no active field).
    A field has: name, model, type, index, relation.
    """

    def __init__(self, registry, model, version: float, active_test: bool = True):
        self.registry = registry
        self.model = model
        self.version = version
        self.active_test = active_test

    def compile(self, domain):
        if domain in (None, False):
            domain = []
        if not isinstance(domain, (list, tuple)):
            raise DomainError(f"Domain() invalid item in domain: {domain!r}")
        items = list(domain)
        nodes = []
        position = 0
        while position < len(items):
            node, position = self.parse(items, position)
            nodes.append(node)
        if not nodes:
            return lambda row: True
        if len(nodes) == 1:
            return nodes[0]
        return lambda row: all(node(row) for node in nodes)

    def parse(self, items, position):
        if position >= len(items):
            raise DomainError("Domain() invalid item in domain: missing operand")
        item = items[position]
        if item == "!":
            inner, position = self.parse(items, position + 1)
            return (lambda row: not inner(row)), position
        if item in ("&", "|"):
            left, position = self.parse(items, position + 1)
            right, position = self.parse(items, position)
            if item == "&":
                return (lambda row: left(row) and right(row)), position
            return (lambda row: left(row) or right(row)), position
        if isinstance(item, (list, tuple)) and len(item) == 3:
            return self.leaf(list(item)), position + 1
        raise DomainError(f"Domain() invalid item in domain: {item!r}")

    def leaf(self, leaf):
        path, operator, value = leaf
        if path in (0, 1) and not isinstance(path, bool) and operator == "=" and value == 1:
            result = path == 1
            return lambda row: result
        if not isinstance(path, str) or not isinstance(operator, str):
            raise DomainError(f"Invalid condition {leaf_repr(leaf)}")
        operator = operator.lower()
        if not (operator in OPERATORS or (self.version >= 19 and operator in OPERATORS_19)):
            word = "operator in condition" if self.version >= 19 else "leaf"
            raise DomainError(f"Invalid {word} {leaf_repr(leaf)}")
        operator = {"<>": "!=", "==": "="}.get(operator, operator)
        return self.path_leaf(self.model, path.split("."), operator, value, leaf)

    def invalid_field(self, model, name, leaf):
        word = "condition" if self.version >= 19 else "leaf"
        return DomainError(f"Invalid field {model.name}.{name} in {word} {leaf_repr(leaf)}")

    def path_leaf(self, model, parts, operator, value, leaf):
        field = model.fields.get(parts[0])
        if field is None:
            raise self.invalid_field(model, parts[0], leaf)
        if len(parts) == 1:
            return self.field_leaf(model, field, operator, value, leaf)
        if field.type not in RELATIONAL:
            raise self.invalid_field(model, ".".join(parts), leaf)
        target = self.registry.get(field.relation)
        inner = self.path_leaf(target, parts[1:], operator, value, leaf)
        matches = {rid for rid, row in self.targets(field, target) if inner(row)}
        return self.relation_test(field, lambda ids: not ids.isdisjoint(matches))

    def field_leaf(self, model, field, operator, value, leaf):
        if operator == "=?":
            if value is None or value is False:
                return lambda row: True
            operator = "="
        if operator in POSITIVE:
            positive = self.field_leaf(model, field, POSITIVE[operator], value, leaf)
            return lambda row: not positive(row)
        if operator in ("child_of", "parent_of"):
            return self.hierarchy(model, field, operator, value, leaf)
        if operator == "any":
            if field.type not in RELATIONAL:
                raise DomainError(f"Invalid operator in condition {leaf_repr(leaf)}")
            target = self.registry.get(field.relation)
            sub = Evaluator(self.registry, target, self.version, self.active_test).compile(value)
            matches = {rid for rid, row in self.targets(field, target) if sub(row)}
            return self.relation_test(field, lambda ids: not ids.isdisjoint(matches))
        if field.type in RELATIONAL:
            return self.relational_leaf(field, operator, value, leaf)
        index = field.index
        if operator in LIKE:
            if value is False or value is None:
                return lambda row: self.falsy(field, row[index])
            if value == "" and operator in ("like", "ilike") and self.version >= 18:
                return lambda row: True
            regex = like_regex(str(value), operator)
            return lambda row: (v := row[index]) is not None and regex.fullmatch(text_of(v)) is not None
        get = self.getter(field)
        if operator == "in":
            values = value if isinstance(value, (list, tuple)) else [value]
            wanted = {self.coerce(field, v) for v in values if v is not False and v is not None}
            with_null = any(v is False or v is None for v in values)
            return lambda row: (v := get(row)) in wanted or (with_null and self.falsy(field, v))
        if value is False or value is None:
            if operator == "=":
                return lambda row: self.falsy(field, get(row))
            raise DomainError(f"Invalid condition {leaf_repr(leaf)}")
        if field.type == "datetime" and self.version >= 19 and operator in ("<=", ">") and is_date_only(value):
            value = (date.fromisoformat(value.strip()) + timedelta(days=1)).isoformat()
            operator = "<" if operator == "<=" else ">="
        target = self.coerce(field, value)
        if operator == "=":
            return lambda row: get(row) == target
        compare = {">": target.__lt__, ">=": target.__le__, "<": target.__gt__, "<=": target.__ge__}[operator]

        def ordered(row):
            v = get(row)
            return v is not None and compare(v) is True
        return ordered

    def getter(self, field):
        index = field.index
        if self.version >= 18 and field.type in NUMERIC:
            return lambda row: 0 if row[index] is None else row[index]
        if self.version >= 18 and field.type in TEXT:
            return lambda row: "" if row[index] is None else row[index]
        if field.type == "boolean":
            return lambda row: bool(row[index])
        return lambda row: row[index]

    @staticmethod
    def falsy(field, value) -> bool:
        if field.type in NUMERIC or field.type == "boolean":
            return not value
        return value is None or value == "" or value == ()

    @staticmethod
    def coerce(field, value):
        try:
            if field.type == "integer":
                return int(value)
            if field.type in ("float", "monetary"):
                return float(value)
            if field.type == "boolean":
                return bool(value)
            if field.type == "date":
                return date.fromisoformat(str(value)[:10])
            if field.type == "datetime":
                return to_datetime(value)
        except (TypeError, ValueError):
            raise DomainError(f"Invalid value {value!r} for field {field.model}.{field.name}") from None
        return value

    def targets(self, field, target):
        """Comodel rows a condition can reach: archived rows count only through many2one."""
        if field.type == "many2one" or not self.active_test or target.active_index is None:
            return target.items()
        active = target.active_index
        return ((rid, row) for rid, row in target.items() if row[active])

    @staticmethod
    def relation_test(field, check):
        index = field.index
        if field.type == "many2one":
            return lambda row: row[index] is not None and check({row[index]})
        return lambda row: check(set(row[index] or ()))

    def relational_leaf(self, field, operator, value, leaf):
        index = field.index
        many = field.type != "many2one"

        def ids_of(row):
            raw = row[index]
            if many:
                return set(raw or ())
            return set() if raw is None else {raw}

        if value is False or value is None:
            if operator in ("=", "in") or operator in LIKE:
                return lambda row: not ids_of(row)
            raise DomainError(f"Invalid condition {leaf_repr(leaf)}")
        values = list(value) if isinstance(value, (list, tuple)) else [value]
        if operator in ("=", "in") and all(v is False or (isinstance(v, int) and not isinstance(v, bool))
                                           for v in values):
            wanted = {v for v in values if v is not False}
            with_null = False in values
            return lambda row: not ids_of(row).isdisjoint(wanted) or (with_null and not ids_of(row))
        if operator in ("<", "<=", ">", ">="):
            bound = values[0]
            compare = {"<": bound.__gt__, "<=": bound.__ge__, ">": bound.__lt__, ">=": bound.__le__}[operator]
            return lambda row: any(compare(rid) is True for rid in ids_of(row))
        target = self.registry.get(field.relation)
        names = [str(v) for v in values if v is not False]
        if operator in ("=", "in"):
            wanted_names = set(names)
            matches = {rid for rid, _ in self.targets(field, target) if target.display_name(rid) in wanted_names}
        else:
            regexes = [like_regex(n, operator) for n in names]
            matches = {rid for rid, _ in self.targets(field, target)
                       if any(r.fullmatch(target.display_name(rid)) for r in regexes)}
        return lambda row: not ids_of(row).isdisjoint(matches)

    def hierarchy(self, model, field, operator, value, leaf):
        target = self.registry.get(field.relation) if field.type in RELATIONAL else model
        parent = target.fields.get("parent_id")
        if parent is None:
            raise DomainError(f"Invalid operator in condition {leaf_repr(leaf)}")
        found = set(value if isinstance(value, (list, tuple)) else [value])
        if operator == "child_of":
            changed = True
            while changed:
                changed = False
                for rid, row in target.items():
                    if rid not in found and row[parent.index] in found:
                        found.add(rid)
                        changed = True
        else:
            frontier = list(found)
            while frontier:
                row = target.row(frontier.pop())
                up = None if row is None else row[parent.index]
                if up is not None and up not in found:
                    found.add(up)
                    frontier.append(up)
        if field.type in RELATIONAL:
            return self.relation_test(field, lambda ids: not ids.isdisjoint(found))
        index = field.index
        return lambda row: row[index] in found
