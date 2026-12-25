"""OData $filter (V2 and V4): tokenizer, parser and compiler to row predicates."""

from __future__ import annotations

import math
import re
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from operator import itemgetter

STRING = "Edm.String"
NUMBER = "number"
BOOLEAN = "Edm.Boolean"
DATETIME = "Edm.DateTime"
DATETIMEOFFSET = "Edm.DateTimeOffset"
DATE = "Edm.Date"
TIME = "time"
GUID = "Edm.Guid"
BINARY = "Edm.Binary"
NULL = "null"

COMPARISON = ("eq", "ne", "gt", "ge", "lt", "le")
ARITHMETIC = ("add", "sub", "mul", "div", "mod")


class FilterError(Exception):
    pass


_TOKEN = re.compile(r"""
    (?P<ws>\s+)
  | (?P<typed>(?:datetimeoffset|datetime|time|guid|binary|duration|X)'(?:[^']|'')*')
  | (?P<string>'(?:[^']|'')*')
  | (?P<guid>[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})
  | (?P<dto>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))
  | (?P<date>\d{4}-\d{2}-\d{2})
  | (?P<tod>\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)
  | (?P<number>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[mMdDfFlL]?)
  | (?P<name>[A-Za-z_][A-Za-z0-9_]*(?:/[A-Za-z_][A-Za-z0-9_]*)*)
  | (?P<punct>[(),])
""", re.VERBOSE)

_DURATION = re.compile(r"^-?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$")


def tokenize(text: str) -> list[tuple[str, str, int]]:
    tokens = []
    pos = 0
    while pos < len(text):
        match = _TOKEN.match(text, pos)
        if not match:
            raise FilterError(f"Invalid token detected at position {pos + 1}")
        kind = match.lastgroup
        if kind != "ws":
            tokens.append((kind, match.group(), pos + 1))
        pos = match.end()
    return tokens


def parse_duration(text: str) -> timedelta:
    match = _DURATION.match(text)
    if not match:
        raise ValueError(text)
    days, hours, minutes, seconds = match.groups()
    value = timedelta(days=int(days or 0), hours=int(hours or 0), minutes=int(minutes or 0),
                      seconds=float(seconds or 0))
    return -value if text.startswith("-") else value


def parse_time_of_day(text: str) -> timedelta:
    parts = text.split(":")
    seconds = float(parts[2]) if len(parts) > 2 else 0.0
    return timedelta(hours=int(parts[0]), minutes=int(parts[1]), seconds=seconds)


def _datetime_value(text: str) -> datetime:
    value = datetime.fromisoformat(text)
    if value.tzinfo is not None:
        value = value.astimezone(timezone.utc).replace(tzinfo=None)
    return value


def _datetimeoffset_value(text: str) -> datetime:
    value = datetime.fromisoformat(text)
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _number_value(text: str):
    suffix = text[-1] if text[-1] in "mMdDfFlL" else ""
    body = text[:-1] if suffix else text
    if suffix in ("d", "D", "f", "F") or "e" in body or "E" in body:
        return float(body)
    if suffix in ("m", "M") or "." in body:
        return Decimal(body)
    return int(body)


class Parser:
    def __init__(self, text: str, version: int):
        self.text = text
        self.version = version
        self.tokens = tokenize(text)
        self.pos = 0

    def peek(self, offset: int = 0):
        index = self.pos + offset
        return self.tokens[index] if index < len(self.tokens) else None

    def next(self):
        token = self.peek()
        if token is None:
            raise FilterError("Unexpected end of filter expression")
        self.pos += 1
        return token

    def at_name(self, *names: str) -> bool:
        token = self.peek()
        return token is not None and token[0] == "name" and token[1] in names

    def at_punct(self, char: str) -> bool:
        token = self.peek()
        return token is not None and token[0] == "punct" and token[1] == char

    def expect_punct(self, char: str):
        token = self.next()
        if token[0] != "punct" or token[1] != char:
            raise FilterError(f"Expected '{char}' at position {token[2]}")
        return token

    def parse(self):
        node = self.parse_or()
        token = self.peek()
        if token is not None:
            raise FilterError(f"Invalid token '{token[1]}' at position {token[2]}")
        return node

    def parse_or(self):
        node = self.parse_and()
        while self.at_name("or"):
            position = self.next()[2]
            node = ("or", position, node, self.parse_and())
        return node

    def parse_and(self):
        node = self.parse_unary()
        while self.at_name("and"):
            position = self.next()[2]
            node = ("and", position, node, self.parse_unary())
        return node

    def parse_unary(self):
        if self.at_name("not"):
            position = self.next()[2]
            return ("not", position, self.parse_unary())
        return self.parse_comparison()

    def parse_comparison(self):
        node = self.parse_additive()
        if self.at_name(*COMPARISON):
            op, position = self.next()[1:3]
            return ("cmp", position, op, node, self.parse_additive())
        if self.at_name("in") and self.version >= 4:
            position = self.next()[2]
            self.expect_punct("(")
            items = [self.parse_primary()]
            while self.at_punct(","):
                self.next()
                items.append(self.parse_primary())
            self.expect_punct(")")
            return ("in", position, node, items)
        return node

    def parse_additive(self):
        node = self.parse_multiplicative()
        while self.at_name("add", "sub"):
            op, position = self.next()[1:3]
            node = ("arith", position, op, node, self.parse_multiplicative())
        return node

    def parse_multiplicative(self):
        node = self.parse_primary()
        while self.at_name("mul", "div", "mod"):
            op, position = self.next()[1:3]
            node = ("arith", position, op, node, self.parse_primary())
        return node

    def parse_primary(self):
        kind, text, position = self.next()
        if kind == "punct" and text == "(":
            node = self.parse_or()
            self.expect_punct(")")
            return node
        if kind == "string":
            return ("lit", position, STRING, text[1:-1].replace("''", "'"))
        if kind == "number":
            return ("lit", position, NUMBER, _number_value(text))
        if kind == "typed":
            return self.typed_literal(text, position)
        if kind in ("dto", "date", "tod", "guid"):
            if self.version < 4:
                raise FilterError(f"Invalid token '{text}' at position {position}")
            try:
                if kind == "dto":
                    return ("lit", position, DATETIMEOFFSET, _datetimeoffset_value(text))
                if kind == "date":
                    return ("lit", position, DATE, date.fromisoformat(text))
                if kind == "tod":
                    return ("lit", position, TIME, parse_time_of_day(text))
            except ValueError:
                raise FilterError(f"Invalid literal '{text}' at position {position}") from None
            return ("lit", position, GUID, text.lower())
        if kind == "name":
            if text == "true":
                return ("lit", position, BOOLEAN, True)
            if text == "false":
                return ("lit", position, BOOLEAN, False)
            if text == "null":
                return ("lit", position, NULL, None)
            if self.at_punct("("):
                self.next()
                args = []
                if not self.at_punct(")"):
                    args.append(self.parse_or())
                    while self.at_punct(","):
                        self.next()
                        args.append(self.parse_or())
                self.expect_punct(")")
                return ("call", position, text, args)
            return ("prop", position, text)
        raise FilterError(f"Invalid token '{text}' at position {position}")

    def typed_literal(self, text: str, position: int):
        prefix, _, rest = text.partition("'")
        value = rest[:-1].replace("''", "'")
        try:
            if prefix == "datetime" and self.version < 4:
                return ("lit", position, DATETIME, _datetime_value(value))
            if prefix == "datetimeoffset" and self.version < 4:
                return ("lit", position, DATETIMEOFFSET, _datetimeoffset_value(value))
            if prefix == "time" and self.version < 4:
                return ("lit", position, TIME, parse_duration(value))
            if prefix == "guid" and self.version < 4:
                return ("lit", position, GUID, value.lower())
            if prefix == "duration" and self.version >= 4:
                return ("lit", position, TIME, parse_duration(value))
            if prefix in ("binary", "X"):
                return ("lit", position, BINARY, value)
        except ValueError:
            raise FilterError(f"Invalid literal {text} at position {position}") from None
        raise FilterError(f"Invalid token '{text}' at position {position}")


def _comparable(left: str, right: str) -> bool:
    if NULL in (left, right) or left == right:
        return True
    return {left, right} == {DATETIME, DATETIMEOFFSET}


def _substring(s, start, length=None):
    return s[start:] if length is None else s[start:start + length]


def _round(value):
    if isinstance(value, Decimal):
        return value.quantize(Decimal(1), rounding="ROUND_HALF_UP")
    return math.floor(value + 0.5)


_DATES = (DATETIME, DATETIMEOFFSET, DATE)
_TIMES = (DATETIME, DATETIMEOFFSET)

# name: (implementation, allowed kinds per argument, required arguments, result kind, OData version or 0)
_FUNCTIONS = {
    "substringof": (lambda a, b: a.casefold() in b.casefold(), [(STRING,), (STRING,)], 2, BOOLEAN, 2),
    "contains": (lambda a, b: b in a, [(STRING,), (STRING,)], 2, BOOLEAN, 4),
    "startswith": (lambda a, b: a.startswith(b), [(STRING,), (STRING,)], 2, BOOLEAN, 0),
    "endswith": (lambda a, b: a.endswith(b), [(STRING,), (STRING,)], 2, BOOLEAN, 0),
    "length": (len, [(STRING,)], 1, NUMBER, 0),
    "indexof": (lambda a, b: a.find(b), [(STRING,), (STRING,)], 2, NUMBER, 0),
    "substring": (_substring, [(STRING,), (NUMBER,), (NUMBER,)], 2, STRING, 0),
    "tolower": (str.lower, [(STRING,)], 1, STRING, 0),
    "toupper": (str.upper, [(STRING,)], 1, STRING, 0),
    "trim": (str.strip, [(STRING,)], 1, STRING, 0),
    "concat": (lambda a, b: a + b, [(STRING,), (STRING,)], 2, STRING, 0),
    "year": (lambda d: d.year, [_DATES], 1, NUMBER, 0),
    "month": (lambda d: d.month, [_DATES], 1, NUMBER, 0),
    "day": (lambda d: d.day, [_DATES], 1, NUMBER, 0),
    "hour": (lambda d: d.hour, [_TIMES], 1, NUMBER, 0),
    "minute": (lambda d: d.minute, [_TIMES], 1, NUMBER, 0),
    "second": (lambda d: d.second, [_TIMES], 1, NUMBER, 0),
    "round": (_round, [(NUMBER,)], 1, NUMBER, 0),
    "floor": (math.floor, [(NUMBER,)], 1, NUMBER, 0),
    "ceiling": (math.ceil, [(NUMBER,)], 1, NUMBER, 0),
}


class Compiler:
    """Turns a parsed filter into fn(row) -> value. Properties map name -> (row index, kind)."""

    def __init__(self, properties: dict[str, tuple[int, str]], version: int, type_name: str):
        self.properties = properties
        self.version = version
        self.type_name = type_name

    def compile(self, node):
        method = getattr(self, "c_" + node[0])
        return method(node)

    def c_lit(self, node):
        _, _, kind, value = node
        return (lambda row: value), kind

    def c_prop(self, node):
        _, position, name = node
        if "/" in name:
            raise FilterError(f"Navigation property in '{name}' is not supported (position {position})")
        if name not in self.properties:
            raise FilterError(f"Property {name} not found in type {self.type_name}")
        index, kind = self.properties[name]
        return itemgetter(index), kind

    def boolean(self, node):
        fn, kind = self.compile(node)
        if kind not in (BOOLEAN, NULL):
            raise FilterError(f"Expression at position {node[1]} is not of type Edm.Boolean")
        return fn

    def c_and(self, node):
        left, right = self.boolean(node[2]), self.boolean(node[3])
        return (lambda row: left(row) is True and right(row) is True), BOOLEAN

    def c_or(self, node):
        left, right = self.boolean(node[2]), self.boolean(node[3])
        return (lambda row: left(row) is True or right(row) is True), BOOLEAN

    def c_not(self, node):
        inner = self.boolean(node[2])

        def negate(row):
            value = inner(row)
            return None if value is None else not value

        return negate, BOOLEAN

    def c_cmp(self, node):
        _, position, op, left_node, right_node = node
        left, left_kind = self.compile(left_node)
        right, right_kind = self.compile(right_node)
        if not _comparable(left_kind, right_kind):
            raise FilterError(f"Invalid parametertype used at function '{op}' (Position: {position})")
        left, right = self._align(left, left_kind, left_node, right, right_kind, right_node)
        if op == "eq":
            return (lambda row: left(row) == right(row)), BOOLEAN
        if op == "ne":
            return (lambda row: left(row) != right(row)), BOOLEAN
        compare = {"gt": lambda a, b: a > b, "ge": lambda a, b: a >= b,
                   "lt": lambda a, b: a < b, "le": lambda a, b: a <= b}[op]

        def ordered(row):
            a, b = left(row), right(row)
            if a is None or b is None:
                return False
            return compare(a, b)

        return ordered, BOOLEAN

    def _align(self, left, left_kind, left_node, right, right_kind, right_node):
        """Makes a DateTime literal comparable with a DateTimeOffset property and back."""
        if {left_kind, right_kind} != {DATETIME, DATETIMEOFFSET}:
            return left, right

        def convert(fn, kind, node):
            if node[0] != "lit":
                return fn
            value = node[3]
            if kind == DATETIME:
                aware = value.replace(tzinfo=timezone.utc)
                return lambda row: aware
            naive = value.astimezone(timezone.utc).replace(tzinfo=None)
            return lambda row: naive

        if left_node[0] == "lit":
            return convert(left, left_kind, left_node), right
        if right_node[0] == "lit":
            return left, convert(right, right_kind, right_node)
        raise FilterError("Cannot compare Edm.DateTime with Edm.DateTimeOffset properties")

    def c_in(self, node):
        _, position, left_node, items = node
        left, left_kind = self.compile(left_node)
        values = []
        for item in items:
            if item[0] != "lit":
                raise FilterError(f"Only literals are allowed in the list of 'in' (position {position})")
            if not _comparable(left_kind, item[2]):
                raise FilterError(f"Invalid parametertype used at function 'in' (Position: {position})")
            values.append(item[3])
        try:
            members = frozenset(values)
            return (lambda row: left(row) in members), BOOLEAN
        except TypeError:
            return (lambda row: left(row) in values), BOOLEAN

    def c_arith(self, node):
        _, position, op, left_node, right_node = node
        left, left_kind = self.compile(left_node)
        right, right_kind = self.compile(right_node)
        if left_kind not in (NUMBER, NULL) or right_kind not in (NUMBER, NULL):
            raise FilterError(f"Invalid parametertype used at function '{op}' (Position: {position})")
        apply = {"add": lambda a, b: a + b, "sub": lambda a, b: a - b, "mul": lambda a, b: a * b,
                 "div": lambda a, b: a / b if b else None, "mod": lambda a, b: a % b if b else None}[op]

        def arith(row):
            a, b = left(row), right(row)
            if a is None or b is None:
                return None
            if isinstance(a, Decimal) and isinstance(b, float):
                a = float(a)
            elif isinstance(b, Decimal) and isinstance(a, float):
                b = float(b)
            return apply(a, b)

        return arith, NUMBER

    def c_call(self, node):
        _, position, name, args = node
        spec = _FUNCTIONS.get(name)
        version = 4 if self.version >= 4 else 2
        if spec is None or spec[4] not in (0, version):
            raise FilterError(f"Function '{name}' is not supported (position {position})")
        impl, kinds, required, result_kind, _ = spec
        if not required <= len(args) <= len(kinds):
            raise FilterError(f"Wrong number of parameters for function '{name}' (Position: {position})")
        fns = []
        for arg, allowed in zip(args, kinds):
            fn, kind = self.compile(arg)
            if kind != NULL and kind not in allowed:
                raise FilterError(f"Invalid parametertype used at function '{name}' (Position: {position})")
            fns.append(fn)

        def call(row):
            values = [fn(row) for fn in fns]
            if any(value is None for value in values):
                return None
            return impl(*values)

        return call, result_kind


def compile_filter(text: str, properties: dict[str, tuple[int, str]], version: int, type_name: str):
    """Returns predicate(row) -> bool, or raises FilterError."""
    node = Parser(text, version).parse()
    fn = Compiler(properties, version, type_name).boolean(node)
    return lambda row: fn(row) is True


def parse_key_literal(text: str, version: int):
    """Parses one literal of a key predicate. Returns (kind, value)."""
    parser = Parser(text, version)
    node = parser.parse_primary()
    if parser.peek() is not None or node[0] != "lit":
        raise FilterError(f"Invalid key predicate value {text}")
    return node[2], node[3]
