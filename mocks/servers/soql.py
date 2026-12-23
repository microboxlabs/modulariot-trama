"""SOQL subset: tokenizer, parser and evaluator over the loaded sObjects."""

from __future__ import annotations

import re
from calendar import monthrange
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta, timezone

KEYWORDS = {
    "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "LIKE", "ORDER", "BY", "ASC", "DESC",
    "NULLS", "FIRST", "LAST", "LIMIT", "OFFSET", "TRUE", "FALSE", "NULL", "GROUP", "HAVING",
    "INCLUDES", "EXCLUDES", "WITH", "FOR", "USING", "TYPEOF", "UPDATE", "VIEW", "REFERENCE",
}
STRING_TYPES = {"id", "string", "textarea", "picklist", "multipicklist", "reference", "email",
                "phone", "url", "combobox", "encryptedstring"}
NUMBER_TYPES = {"int", "double", "currency", "percent", "long"}
AGGREGATES = {"COUNT", "COUNT_DISTINCT", "SUM", "AVG", "MIN", "MAX"}
MAX_OFFSET = 2000


class SoqlError(Exception):
    def __init__(self, code: str, message: str, position: int | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.position = position

    def render(self, query: str) -> str:
        if self.position is None:
            return self.message
        position = min(self.position, len(query))
        row = query.count("\n", 0, position) + 1
        line_start = query.rfind("\n", 0, position) + 1
        line_end = query.find("\n", position)
        line = query[line_start:] if line_end < 0 else query[line_start:line_end]
        column = position - line_start + 1
        start = 0 if len(line) <= 70 else max(0, column - 1 - 30)
        excerpt = line[start:start + 70]
        caret = " " * (column - 1 - start) + "^"
        return f"\n{excerpt}\n{caret}\nERROR at Row:{row}:Column:{column}\n{self.message}"


def malformed(message: str, position: int | None) -> SoqlError:
    return SoqlError("MALFORMED_QUERY", message, position)


_TOKEN = re.compile(r"""
    (?P<ws>\s+)
  | (?P<string>'(?:[^'\\]|\\.)*')
  | (?P<datetime>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))
  | (?P<date>\d{4}-\d{2}-\d{2})
  | (?P<number>[+-]?(?:\d+(?:\.\d*)?|\.\d+))
  | (?P<name>[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)
  | (?P<op>!=|<>|<=|>=|=|<|>)
  | (?P<punct>[(),:])
""", re.VERBOSE)

_ESCAPES = {"n": "\n", "r": "\r", "t": "\t", "b": "\b", "f": "\f", "'": "'", '"': '"', "\\": "\\"}


@dataclass
class Token:
    kind: str
    text: str
    pos: int

    @property
    def upper(self) -> str:
        return self.text.upper()


def tokenize(text: str) -> list[Token]:
    tokens = []
    pos = 0
    while pos < len(text):
        match = _TOKEN.match(text, pos)
        if not match:
            if text[pos] == "'":
                raise malformed("line 1:%d no viable alternative at character '''" % pos, pos)
            raise malformed(f"unexpected token: '{text[pos]}'", pos)
        if match.lastgroup != "ws":
            tokens.append(Token(match.lastgroup, match.group(), pos))
        pos = match.end()
    return tokens


def unescape(literal: str, keep_like_escapes: bool = False) -> str:
    """Decodes a quoted SOQL string. LIKE keeps \\% and \\_ as escaped wildcards."""
    body = literal[1:-1]
    out = []
    i = 0
    while i < len(body):
        char = body[i]
        if char == "\\" and i + 1 < len(body):
            nxt = body[i + 1]
            if nxt in "%_":
                out.append("\\" + nxt if keep_like_escapes else nxt)
            else:
                out.append(_ESCAPES.get(nxt, nxt))
            i += 2
            continue
        out.append(char)
        i += 1
    return "".join(out)


# -- date literals --------------------------------------------------------------------------

def _month_add(day: date, months: int) -> date:
    index = day.year * 12 + day.month - 1 + months
    return date(index // 12, index % 12 + 1, 1)


def _quarter_start(day: date, offset: int = 0) -> date:
    start = date(day.year, (day.month - 1) // 3 * 3 + 1, 1)
    return _month_add(start, offset * 3)


def _week_start(day: date) -> date:
    return day - timedelta(days=(day.weekday() + 1) % 7)


def _end_of_month(day: date) -> date:
    return day.replace(day=monthrange(day.year, day.month)[1])


def date_literal_range(name: str, n: int | None, today: date) -> tuple[date, date]:
    """Inclusive (first day, last day) of a SOQL date literal."""
    if name == "TODAY":
        return today, today
    if name == "YESTERDAY":
        return today - timedelta(days=1), today - timedelta(days=1)
    if name == "TOMORROW":
        return today + timedelta(days=1), today + timedelta(days=1)
    if name in ("LAST_N_DAYS", "LAST_90_DAYS"):
        days = 90 if name == "LAST_90_DAYS" else n
        return today - timedelta(days=days), today
    if name in ("NEXT_N_DAYS", "NEXT_90_DAYS"):
        days = 90 if name == "NEXT_90_DAYS" else n
        return today + timedelta(days=1), today + timedelta(days=days)
    if name == "N_DAYS_AGO":
        return today - timedelta(days=n), today - timedelta(days=n)
    week = _week_start(today)
    if name == "THIS_WEEK":
        return week, week + timedelta(days=6)
    if name == "LAST_WEEK":
        return week - timedelta(days=7), week - timedelta(days=1)
    if name == "NEXT_WEEK":
        return week + timedelta(days=7), week + timedelta(days=13)
    if name == "LAST_N_WEEKS":
        return week - timedelta(days=7 * n), week - timedelta(days=1)
    if name == "NEXT_N_WEEKS":
        return week + timedelta(days=7), week + timedelta(days=7 * n + 6)
    month = today.replace(day=1)
    if name == "THIS_MONTH":
        return month, _end_of_month(month)
    if name == "LAST_MONTH":
        start = _month_add(month, -1)
        return start, _end_of_month(start)
    if name == "NEXT_MONTH":
        start = _month_add(month, 1)
        return start, _end_of_month(start)
    if name == "LAST_N_MONTHS":
        return _month_add(month, -n), month - timedelta(days=1)
    if name == "NEXT_N_MONTHS":
        return _month_add(month, 1), _month_add(month, n + 1) - timedelta(days=1)
    quarter = _quarter_start(today)
    if name in ("THIS_QUARTER", "THIS_FISCAL_QUARTER"):
        return quarter, _quarter_start(today, 1) - timedelta(days=1)
    if name in ("LAST_QUARTER", "LAST_FISCAL_QUARTER"):
        return _quarter_start(today, -1), quarter - timedelta(days=1)
    if name in ("NEXT_QUARTER", "NEXT_FISCAL_QUARTER"):
        return _quarter_start(today, 1), _quarter_start(today, 2) - timedelta(days=1)
    if name == "LAST_N_QUARTERS":
        return _quarter_start(today, -n), quarter - timedelta(days=1)
    if name == "NEXT_N_QUARTERS":
        return _quarter_start(today, 1), _quarter_start(today, n + 1) - timedelta(days=1)
    year = date(today.year, 1, 1)
    if name in ("THIS_YEAR", "THIS_FISCAL_YEAR"):
        return year, date(today.year, 12, 31)
    if name in ("LAST_YEAR", "LAST_FISCAL_YEAR"):
        return date(today.year - 1, 1, 1), date(today.year - 1, 12, 31)
    if name in ("NEXT_YEAR", "NEXT_FISCAL_YEAR"):
        return date(today.year + 1, 1, 1), date(today.year + 1, 12, 31)
    if name == "LAST_N_YEARS":
        return date(today.year - n, 1, 1), date(today.year - 1, 12, 31)
    if name == "NEXT_N_YEARS":
        return date(today.year + 1, 1, 1), date(today.year + n, 12, 31)
    raise KeyError(name)


DATE_LITERALS = {
    "TODAY", "YESTERDAY", "TOMORROW", "LAST_90_DAYS", "NEXT_90_DAYS", "THIS_WEEK", "LAST_WEEK",
    "NEXT_WEEK", "THIS_MONTH", "LAST_MONTH", "NEXT_MONTH", "THIS_QUARTER", "LAST_QUARTER",
    "NEXT_QUARTER", "THIS_YEAR", "LAST_YEAR", "NEXT_YEAR", "THIS_FISCAL_QUARTER",
    "LAST_FISCAL_QUARTER", "NEXT_FISCAL_QUARTER", "THIS_FISCAL_YEAR", "LAST_FISCAL_YEAR",
    "NEXT_FISCAL_YEAR",
}
DATE_LITERALS_N = {
    "LAST_N_DAYS", "NEXT_N_DAYS", "N_DAYS_AGO", "LAST_N_WEEKS", "NEXT_N_WEEKS", "LAST_N_MONTHS",
    "NEXT_N_MONTHS", "LAST_N_QUARTERS", "NEXT_N_QUARTERS", "LAST_N_YEARS", "NEXT_N_YEARS",
}


# -- syntax tree ------------------------------------------------------------------------------

@dataclass
class FieldRef:
    path: list[str]
    pos: int

    @property
    def text(self) -> str:
        return ".".join(self.path)


@dataclass
class Literal:
    kind: str
    value: object
    pos: int
    text: str = ""


@dataclass
class Comparison:
    field: FieldRef
    op: str
    value: object
    pos: int


@dataclass
class Logical:
    op: str
    items: list


@dataclass
class Negation:
    item: object


@dataclass
class SelectItem:
    field: FieldRef | None
    function: str | None = None
    alias: str | None = None
    pos: int = 0


@dataclass
class OrderItem:
    field: FieldRef
    descending: bool = False
    nulls_first: bool = True


@dataclass
class Query:
    count_only: bool
    items: list[SelectItem]
    sobject: str
    sobject_pos: int
    alias: str | None = None
    where: object = None
    group_by: list[FieldRef] = field(default_factory=list)
    order_by: list[OrderItem] = field(default_factory=list)
    limit: int | None = None
    offset: int | None = None


class Parser:
    def __init__(self, text: str):
        self.text = text
        self.tokens = tokenize(text)
        self.i = 0

    def peek(self, offset: int = 0) -> Token | None:
        index = self.i + offset
        return self.tokens[index] if index < len(self.tokens) else None

    def unexpected(self, token: Token | None) -> SoqlError:
        if token is None:
            return malformed("unexpected token: <EOF>", len(self.text))
        if token.pos == 0:
            return SoqlError("MALFORMED_QUERY", f"unexpected token: '{token.text}'")
        return malformed(f"unexpected token: '{token.text}'", token.pos)

    def take(self) -> Token:
        token = self.peek()
        if token is None:
            raise self.unexpected(None)
        self.i += 1
        return token

    def at_keyword(self, *words: str) -> bool:
        token = self.peek()
        return token is not None and token.kind == "name" and token.upper in words

    def expect_keyword(self, word: str) -> Token:
        token = self.take()
        if token.kind != "name" or token.upper != word:
            raise self.unexpected(token)
        return token

    def at_punct(self, char: str) -> bool:
        token = self.peek()
        return token is not None and token.kind == "punct" and token.text == char

    def expect_punct(self, char: str) -> Token:
        token = self.take()
        if token.kind != "punct" or token.text != char:
            raise self.unexpected(token)
        return token

    def parse(self) -> Query:
        self.expect_keyword("SELECT")
        count_only = False
        items: list[SelectItem] = []
        if self.at_keyword("COUNT") and self.peek(1) and self.peek(1).text == "(" \
                and self.peek(2) and self.peek(2).text == ")":
            self.i += 3
            count_only = True
        else:
            items.append(self.select_item())
            while self.at_punct(","):
                self.take()
                items.append(self.select_item())
        self.expect_keyword("FROM")
        token = self.take()
        if token.kind != "name" or token.upper in KEYWORDS or "." in token.text:
            raise self.unexpected(token)
        query = Query(count_only, items, token.text, token.pos)
        nxt = self.peek()
        if nxt is not None and nxt.kind == "name" and nxt.upper not in KEYWORDS:
            query.alias = self.take().text
        if self.at_keyword("USING"):
            raise self.unexpected(self.peek())
        if self.at_keyword("WHERE"):
            self.take()
            query.where = self.condition()
        if self.at_keyword("GROUP"):
            self.take()
            self.expect_keyword("BY")
            query.group_by.append(self.field_ref())
            while self.at_punct(","):
                self.take()
                query.group_by.append(self.field_ref())
        if self.at_keyword("ORDER"):
            self.take()
            self.expect_keyword("BY")
            query.order_by.append(self.order_item())
            while self.at_punct(","):
                self.take()
                query.order_by.append(self.order_item())
        if self.at_keyword("LIMIT"):
            self.take()
            query.limit = self.integer()
        if self.at_keyword("OFFSET"):
            self.take()
            token = self.peek()
            query.offset = self.integer(allow_negative=True)
            if query.offset < 0:
                raise malformed("SOQL offset must be a non-negative value", token.pos)
        if self.at_keyword("FOR"):
            self.take()
            token = self.take()
            if token.upper not in ("VIEW", "REFERENCE", "UPDATE"):
                raise self.unexpected(token)
        if self.peek() is not None:
            raise self.unexpected(self.peek())
        return query

    def integer(self, allow_negative: bool = False) -> int:
        token = self.take()
        if token.kind != "number" or not re.fullmatch(r"[+-]?\d+", token.text):
            raise self.unexpected(token)
        value = int(token.text)
        if value < 0 and not allow_negative:
            raise self.unexpected(token)
        return value

    def field_ref(self) -> FieldRef:
        token = self.take()
        if token.kind != "name" or token.upper in KEYWORDS:
            raise self.unexpected(token)
        return FieldRef(token.text.split("."), token.pos)

    def select_item(self) -> SelectItem:
        token = self.peek()
        if token is not None and token.kind == "punct" and token.text == "(":
            raise self.unexpected(token)
        if token is not None and token.kind == "name" and token.upper == "TYPEOF":
            raise self.unexpected(token)
        if token is not None and token.kind == "name" and token.upper in AGGREGATES \
                and self.peek(1) is not None and self.peek(1).text == "(":
            self.i += 2
            ref = None if self.at_punct(")") and token.upper == "COUNT" else self.field_ref()
            self.expect_punct(")")
            alias = None
            nxt = self.peek()
            if nxt is not None and nxt.kind == "name" and nxt.upper not in KEYWORDS:
                alias = self.take().text
            return SelectItem(ref, token.upper, alias, token.pos)
        ref = self.field_ref()
        return SelectItem(ref, None, None, ref.pos)

    def order_item(self) -> OrderItem:
        ref = self.field_ref()
        item = OrderItem(ref)
        if self.at_keyword("ASC", "DESC"):
            item.descending = self.take().upper == "DESC"
        if self.at_keyword("NULLS"):
            self.take()
            token = self.take()
            if token.upper not in ("FIRST", "LAST"):
                raise self.unexpected(token)
            item.nulls_first = token.upper == "FIRST"
        return item

    def condition(self):
        """AND and OR cannot be mixed at one level without parentheses."""
        first = self.unary()
        if not self.at_keyword("AND", "OR"):
            return first
        op = self.peek().upper
        items = [first]
        while self.at_keyword("AND", "OR"):
            token = self.take()
            if token.upper != op:
                raise self.unexpected(token)
            items.append(self.unary())
        return Logical(op, items)

    def unary(self):
        if self.at_keyword("NOT"):
            self.take()
            return Negation(self.unary())
        if self.at_punct("("):
            self.take()
            inner = self.condition()
            self.expect_punct(")")
            return inner
        return self.comparison()

    def comparison(self) -> Comparison:
        ref = self.field_ref()
        token = self.take()
        if token.kind == "op":
            op = "!=" if token.text == "<>" else token.text
            return Comparison(ref, op, self.value(), token.pos)
        upper = token.upper if token.kind == "name" else ""
        if upper == "LIKE":
            return Comparison(ref, "LIKE", self.value(), token.pos)
        if upper == "NOT" and self.at_keyword("IN"):
            self.take()
            return Comparison(ref, "NOT IN", self.value_list(), token.pos)
        if upper in ("IN", "INCLUDES", "EXCLUDES"):
            return Comparison(ref, upper, self.value_list(), token.pos)
        raise self.unexpected(token)

    def value_list(self) -> list[Literal]:
        self.expect_punct("(")
        token = self.peek()
        if token is not None and token.kind == "name" and token.upper == "SELECT":
            raise self.unexpected(token)
        values = [self.value()]
        while self.at_punct(","):
            self.take()
            values.append(self.value())
        self.expect_punct(")")
        return values

    def value(self) -> Literal:
        token = self.take()
        if token.kind == "string":
            return Literal("string", token.text, token.pos, token.text)
        if token.kind == "number":
            number = float(token.text) if any(c in token.text for c in ".") else int(token.text)
            return Literal("number", number, token.pos, token.text)
        if token.kind == "date":
            try:
                return Literal("date", date.fromisoformat(token.text), token.pos, token.text)
            except ValueError:
                raise malformed(f"line 1:{token.pos} no viable alternative at character", token.pos) from None
        if token.kind == "datetime":
            try:
                value = datetime.fromisoformat(token.text).astimezone(timezone.utc)
            except ValueError:
                raise malformed(f"unexpected token: '{token.text}'", token.pos) from None
            return Literal("datetime", value, token.pos, token.text)
        if token.kind == "name":
            upper = token.upper
            if upper in ("TRUE", "FALSE"):
                return Literal("boolean", upper == "TRUE", token.pos, token.text)
            if upper == "NULL":
                return Literal("null", None, token.pos, token.text)
            if upper in DATE_LITERALS:
                return Literal("dateliteral", (upper, None), token.pos, token.text)
            if upper in DATE_LITERALS_N:
                self.expect_punct(":")
                n = self.integer()
                return Literal("dateliteral", (upper, n), token.pos, f"{token.text}:{n}")
        raise self.unexpected(token)


def parse(text: str) -> Query:
    return Parser(text).parse()


# -- evaluation -------------------------------------------------------------------------------

def like_regex(pattern: str) -> re.Pattern:
    out = []
    i = 0
    while i < len(pattern):
        char = pattern[i]
        if char == "\\" and i + 1 < len(pattern):
            out.append(re.escape(pattern[i + 1]))
            i += 2
            continue
        if char == "%":
            out.append(".*")
        elif char == "_":
            out.append(".")
        else:
            out.append(re.escape(char))
        i += 1
    return re.compile("".join(out), re.IGNORECASE | re.DOTALL)


def valid_id(text: str) -> bool:
    return len(text) in (15, 18) and text.isalnum()


class Compiler:
    """Builds row predicates and getters. The catalog resolves objects and field paths."""

    def __init__(self, catalog, sobject, query: Query, today: date, now: datetime):
        self.catalog = catalog
        self.sobject = sobject
        self.query = query
        self.today = today
        self.now = now

    def resolve(self, ref: FieldRef):
        path = list(ref.path)
        if self.query.alias and len(path) > 1 and path[0].lower() == self.query.alias.lower():
            path = path[1:]
        return self.catalog.resolve_path(self.sobject, path, ref.pos, ref.text)

    def predicate(self, node):
        if node is None:
            return None
        if isinstance(node, Logical):
            parts = [self.predicate(item) for item in node.items]
            if node.op == "AND":
                return lambda row: all(p(row) for p in parts)
            return lambda row: any(p(row) for p in parts)
        if isinstance(node, Negation):
            inner = self.predicate(node.item)
            return lambda row: not inner(row)
        return self.comparison(node)

    def literal_value(self, field_def, literal: Literal, ftype: str):
        """Checks a literal against a field type and returns the comparable value."""
        name = field_def.name
        soap = field_def.soap_type.split(":")[-1]
        kind = literal.kind
        if kind == "null":
            return None
        if ftype in ("id", "reference"):
            if kind != "string":
                raise SoqlError("INVALID_FIELD", f"value of filter criterion for field '{name}' must be "
                                f"of type id and should be enclosed in quotes", literal.pos)
            value = unescape(literal.value)
            if not valid_id(value):
                raise SoqlError("INVALID_QUERY_FILTER_OPERATOR", f"invalid ID field: {value}", literal.pos)
            return value[:15]
        if ftype in STRING_TYPES:
            if kind != "string":
                raise SoqlError("INVALID_FIELD", f"value of filter criterion for field '{name}' must be "
                                f"of type string and should be enclosed in quotes", literal.pos)
            return unescape(literal.value).casefold()
        if ftype in NUMBER_TYPES:
            if kind != "number":
                raise SoqlError("INVALID_FIELD", f"value of filter criterion for field '{name}' must be "
                                f"of type {soap} and should not be enclosed in quotes", literal.pos)
            return literal.value
        if ftype == "boolean":
            if kind != "boolean":
                raise SoqlError("INVALID_FIELD", f"value of filter criterion for field '{name}' must be "
                                f"of type boolean and should not be enclosed in quotes", literal.pos)
            return literal.value
        if ftype == "date":
            if kind not in ("date", "dateliteral"):
                raise SoqlError("INVALID_FIELD", f"value of filter criterion for field '{name}' must be "
                                f"of type date and should not be enclosed in quotes", literal.pos)
            return literal.value
        if ftype == "datetime":
            if kind not in ("datetime", "dateliteral"):
                raise SoqlError("INVALID_FIELD", f"value of filter criterion for field '{name}' must be "
                                f"of type dateTime and should not be enclosed in quotes", literal.pos)
            return literal.value
        if kind != "string":
            raise SoqlError("INVALID_FIELD", f"value of filter criterion for field '{name}' must be "
                            f"of type {soap} and should be enclosed in quotes", literal.pos)
        return unescape(literal.value).casefold()

    @staticmethod
    def comparable(getter, ftype: str):
        """Ids compare on their first 15 characters, other text without case."""
        if ftype in ("id", "reference"):
            def short_id(row):
                value = getter(row)
                return None if value is None else value[:15]
            return short_id
        if ftype == "boolean":
            return lambda row: bool(getter(row))
        if ftype in NUMBER_TYPES or ftype in ("date", "datetime"):
            return getter

        def folded(row):
            value = getter(row)
            return None if value is None else value.casefold()
        return folded

    def date_range(self, literal: Literal, ftype: str):
        name, n = literal.value
        first, last = date_literal_range(name, n, self.today)
        if ftype == "date":
            return first, last, True
        start = datetime.combine(first, time(), timezone.utc)
        end = datetime.combine(last + timedelta(days=1), time(), timezone.utc)
        if name in ("LAST_N_DAYS", "LAST_90_DAYS"):
            end = min(end, self.now + timedelta(microseconds=1))
        return start, end, False

    def comparison(self, node: Comparison):
        field_def, getter = self.resolve(node.field)
        ftype = field_def.type
        op = node.op
        value_of = self.comparable(getter, ftype)
        if op in ("IN", "NOT IN"):
            values = [self.literal_value(field_def, item, ftype) for item in node.value]
            if any(isinstance(v, tuple) for v in values):
                raise malformed("unexpected token: date literal in IN list", node.pos)
            has_null = None in values
            members = {v for v in values if v is not None}
            if op == "IN":
                return lambda row: (v := value_of(row)) in members or (v is None and has_null)
            return lambda row: not ((v := value_of(row)) in members or (v is None and has_null))
        if op in ("INCLUDES", "EXCLUDES"):
            if ftype != "multipicklist":
                raise SoqlError("INVALID_FIELD", f"includes or excludes operator only valid on "
                                f"multipicklist field", node.pos)
            wanted = [{part.strip() for part in self.literal_value(field_def, item, ftype).split(";")}
                      for item in node.value]

            def includes(row):
                v = value_of(row)
                chosen = set() if v is None else {part.strip() for part in v.split(";")}
                return any(w <= chosen for w in wanted)

            return includes if op == "INCLUDES" else (lambda row: not includes(row))
        literal: Literal = node.value
        if op == "LIKE":
            if ftype not in STRING_TYPES:
                raise SoqlError("INVALID_FIELD", f"invalid operator on {field_def.type} field: "
                                f"{field_def.name}", node.pos)
            if literal.kind != "string":
                raise SoqlError("INVALID_FIELD", f"value of filter criterion for field '{field_def.name}' "
                                "must be of type string and should be enclosed in quotes", literal.pos)
            regex = like_regex(unescape(literal.value, keep_like_escapes=True))
            return lambda row: (v := getter(row)) is not None and regex.fullmatch(v) is not None
        if ftype == "boolean" and op not in ("=", "!="):
            raise SoqlError("INVALID_FIELD", f"invalid operator on boolean field: {field_def.name}", node.pos)
        target = self.literal_value(field_def, literal, ftype)
        if literal.kind == "dateliteral":
            start, end, inclusive = self.date_range(literal, ftype)
            return self.range_predicate(op, value_of, start, end, inclusive)
        if op == "=":
            return lambda row: value_of(row) == target
        if op == "!=":
            return lambda row: value_of(row) != target
        if target is None:
            return lambda row: False
        compare = {"<": lambda a: a < target, "<=": lambda a: a <= target,
                   ">": lambda a: a > target, ">=": lambda a: a >= target}[op]
        return lambda row: (v := value_of(row)) is not None and compare(v)

    @staticmethod
    def range_predicate(op, value_of, start, end, inclusive):
        """Date literals are ranges: = inside, < before the start, > after the end."""
        def inside(v):
            return start <= v <= end if inclusive else start <= v < end

        def after(v):
            return v > end if inclusive else v >= end

        tests = {"=": inside, "!=": lambda v: not inside(v), "<": lambda v: v < start,
                 ">=": lambda v: v >= start, ">": after, "<=": lambda v: not after(v)}
        test = tests[op]
        if op == "!=":
            return lambda row: (v := value_of(row)) is None or test(v)
        return lambda row: (v := value_of(row)) is not None and test(v)

    def sort_keys(self):
        keys = []
        for item in self.query.order_by:
            field_def, getter = self.resolve(item.field)
            if field_def.type in ("textarea", "multipicklist") and not field_def.sortable:
                raise SoqlError("INVALID_FIELD", f"field '{field_def.name}' can not be sorted in a query "
                                "call", item.field.pos)
            keys.append((self.comparable(getter, field_def.type), item.descending, item.nulls_first))
        return keys
