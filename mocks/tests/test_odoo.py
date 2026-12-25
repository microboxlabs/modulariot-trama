import json
import shutil
import tempfile
import time
import unittest
from pathlib import Path

from support import FIXTURES, ServerTest, write_jsonl

from servers import odoo

KEY = "demo-secret"
BEARER = {"Authorization": f"bearer {KEY}", "Content-Type": "application/json"}


def rpc(service, method, *args, request_id=1):
    return {"jsonrpc": "2.0", "method": "call", "id": request_id,
            "params": {"service": service, "method": method, "args": list(args)}}


class OdooTest(ServerTest):
    version = "19.0"

    @classmethod
    def make_app(cls):
        return odoo.OdooApp(FIXTURES / "odoo", version=cls.version)

    def call(self, service, method, *args):
        reply = self.client.post("/jsonrpc", rpc(service, method, *args))
        self.assertEqual(reply.status, 200)
        return reply.json()

    def execute(self, model, method, args, kwargs=None):
        body = self.call("object", "execute_kw", "demo", 2, KEY, model, method, args, kwargs or {})
        self.assertNotIn("error", body, body.get("error"))
        return body["result"]

    def execute_error(self, model, method, args, kwargs=None) -> dict:
        body = self.call("object", "execute_kw", "demo", 2, KEY, model, method, args, kwargs or {})
        self.assertNotIn("result", body)
        return body["error"]

    def search(self, model, domain, **kwargs):
        return self.execute(model, "search", [domain], kwargs)


class JsonRpcTest(OdooTest):
    def test_version(self):
        self.assertEqual(self.call("common", "version")["result"], {
            "server_version": "19.0", "server_version_info": [19, 0, 0, "final", 0, ""],
            "server_serie": "19.0", "protocol_version": 1})

    def test_authenticate(self):
        self.assertEqual(self.call("common", "authenticate", "demo", "demo@example.com", KEY, {})["result"], 2)
        self.assertIs(self.call("common", "authenticate", "demo", "demo@example.com", "bad", {})["result"], False)
        self.assertIs(self.call("common", "login", "demo", "otro@example.com", KEY)["result"], False)
        self.assertEqual(self.call("common", "login", "demo", "demo@example.com", KEY)["result"], 2)

    def test_authenticate_needs_four_arguments(self):
        error = self.call("common", "authenticate", "demo", "demo@example.com", KEY)["error"]
        self.assertEqual(error["data"]["name"], "builtins.TypeError")
        self.assertIn("missing 1 required positional argument: 'user_agent_env'", error["data"]["message"])

    def test_unknown_database(self):
        error = self.call("common", "authenticate", "nope", "demo@example.com", KEY, {})["error"]
        self.assertEqual(error["data"]["name"], "psycopg2.OperationalError")
        self.assertIn('database "nope" does not exist', error["data"]["message"])

    def test_wrong_key_is_access_denied(self):
        reply = self.client.post("/jsonrpc", rpc("object", "execute_kw", "demo", 2, "bad", "res.partner",
                                                 "search", [[]], request_id=7))
        self.assertEqual(reply.status, 200)
        self.assertEqual(reply.json(), {"jsonrpc": "2.0", "id": 7, "error": {
            "code": 0, "message": "Odoo Server Error", "data": {
                "name": "odoo.exceptions.AccessDenied", "message": "Access Denied", "arguments": ["Access Denied"],
                "context": {}, "debug": "odoo.exceptions.AccessDenied: Access Denied\n"}}})
        self.assertTrue(reply.text.startswith('{"jsonrpc":"2.0","id":7,"error":'))

    def test_wrong_uid_is_access_denied(self):
        body = self.call("object", "execute_kw", "demo", 6, KEY, "res.partner", "search", [[]])
        self.assertEqual(body["error"]["data"]["name"], "odoo.exceptions.AccessDenied")

    def test_db_list(self):
        self.assertEqual(self.call("db", "list")["result"], ["demo"])

    def test_execute_errors(self):
        cases = [
            ("foo.bar", "search", [[]], {}, "odoo.exceptions.UserError", "Object foo.bar doesn't exist"),
            ("res.partner", "frobnicate", [], {}, "builtins.AttributeError",
             "The method 'res.partner.frobnicate' does not exist"),
            ("res.partner", "_search", [[]], {}, "odoo.exceptions.AccessError",
             "Private methods (such as 'res.partner._search') cannot be called remotely."),
            ("res.partner", "search", [[["nope", "=", 1]]], {}, "builtins.ValueError",
             "Invalid field res.partner.nope in condition ('nope', '=', 1)"),
            ("res.partner", "search", [[["name", ">>", "x"]]], {}, "builtins.ValueError",
             "Invalid operator in condition ('name', '>>', 'x')"),
            ("res.partner", "search_read", [[], ["nope"]], {}, "builtins.ValueError",
             "Invalid field 'nope' on 'res.partner'"),
            ("res.partner", "search", [[]], {"order": "name sideways"}, "odoo.exceptions.UserError",
             'Invalid "order" specified (name sideways). A valid "order" specification is a comma-separated '
             "list of valid field names (optionally followed by asc/desc for the direction)"),
            ("res.partner", "search", [[]], {"order": "nope desc"}, "builtins.ValueError",
             "Invalid field 'nope' on model 'res.partner'"),
            ("res.partner", "search", [], {}, "builtins.TypeError",
             "BaseModel.search() missing 1 required positional argument: 'domain'"),
            ("res.partner", "search_read", [[]], {"limits": 5}, "builtins.TypeError",
             "BaseModel.read() got an unexpected keyword argument 'limits'"),
        ]
        for model, method, args, kwargs, name, message in cases:
            with self.subTest(model=model, method=method, args=args):
                error = self.execute_error(model, method, args, kwargs)
                self.assertEqual((error["code"], error["message"]), (0, "Odoo Server Error"))
                self.assertEqual(list(error["data"]), ["name", "message", "arguments", "context", "debug"])
                self.assertEqual((error["data"]["name"], error["data"]["message"]), (name, message))

    def test_invalid_json(self):
        reply = self.client.post("/jsonrpc", "{nope", {"Content-Type": "application/json"})
        self.assertEqual(reply.status, 200)
        self.assertEqual(reply.json()["error"]["data"]["name"], "werkzeug.exceptions.BadRequest")

    def test_execute_positional_form(self):
        body = self.call("object", "execute", "demo", 2, KEY, "res.partner", "search_count", [])
        self.assertEqual(body["result"], 4)


class ValuesTest(OdooTest):
    def test_search_read_values(self):
        rows = self.execute("sale.order", "search_read", [[["name", "in", ["S00002", "S00003"]]]], {
            "fields": ["name", "partner_id", "date_order", "validity_date", "state", "amount_total", "order_line",
                       "note", "user_id", "lot_id"], "order": "name"})
        self.assertEqual(rows, [
            {"id": 2, "name": "S00002", "partner_id": [3, "Minera Cordillera Ltda"],
             "date_order": "2026-12-15 23:30:00", "validity_date": False, "state": "draft",
             "amount_total": 500000.5, "order_line": [2], "note": "Entrega en faena", "user_id": [2, "Demo Trama"],
             "lot_id": False},
            {"id": 3, "name": "S00003", "partner_id": [3, "Minera Cordillera Ltda"],
             "date_order": "2026-12-16 00:00:00", "validity_date": "2027-01-15", "state": "cancel",
             "amount_total": 0.0, "order_line": [], "note": False, "user_id": False, "lot_id": False}])

    def test_numbers_and_text(self):
        rows = self.execute("res.partner", "read", [[2, 1, 5]], {
            "fields": ["customer_rank", "credit_limit", "x_big", "city", "category_id"]})
        self.assertEqual(rows, [
            {"id": 2, "customer_rank": 0, "credit_limit": 0.0, "x_big": 0, "city": False, "category_id": []},
            {"id": 1, "customer_rank": 5, "credit_limit": 1000000.0, "x_big": 3000000000.0, "city": "Punta Arenas",
             "category_id": [1]},
            {"id": 5, "customer_rank": 0, "credit_limit": 500000.0, "x_big": 1, "city": "", "category_id": []}])
        raw = self.client.post("/jsonrpc", rpc("object", "execute_kw", "demo", 2, KEY, "res.partner", "read",
                                               [[1]], {"fields": ["x_big", "credit_limit"]})).text
        self.assertIn('"x_big":3000000000.0', raw)

    def test_display_names_and_load(self):
        rows = self.execute("res.partner", "read", [[2]], {"fields": ["display_name", "parent_id"]})
        self.assertEqual(rows, [{"id": 2, "display_name": "Ferretería Austral SpA, Ana Rojas",
                                 "parent_id": [1, "Ferretería Austral SpA"]}])
        rows = self.execute("res.partner", "read", [[2], ["parent_id"]], {"load": None})
        self.assertEqual(rows, [{"id": 2, "parent_id": 1}])
        rows = self.execute("res.partner", "read", [[5], ["display_name"]])
        self.assertEqual(rows[0]["display_name"], "Comercial Lago Azul")

    def test_read_drops_missing_ids_and_keeps_archived(self):
        rows = self.execute("res.partner", "read", [[4, 999, 1], ["name"]])
        self.assertEqual(rows, [{"id": 4, "name": "Taller Viejo"}, {"id": 1, "name": "Ferretería Austral SpA"}])

    def test_x2many_values_leave_out_archived(self):
        rows = self.execute("sale.order", "read", [[1], ["order_line"]])
        self.assertEqual(rows[0]["order_line"], [1, 4])

    def test_all_fields_by_default(self):
        row = self.execute("sale.order", "search_read", [[["id", "=", 1]]])[0]
        self.assertEqual(list(row)[:3], ["id", "display_name", "name"])
        self.assertEqual(row["display_name"], "S00001")

    def test_fields_get(self):
        fields = self.execute("sale.order", "fields_get", [], {"allfields": ["state", "partner_id", "amount_total"]})
        self.assertEqual(list(fields), ["partner_id", "state", "amount_total"])
        state = fields["state"]
        self.assertEqual(list(state), sorted(state))
        self.assertEqual(state["selection"][0], ["draft", "Cotización"])
        self.assertEqual((state["type"], state["string"], state["store"]), ("selection", "Estado", True))
        self.assertNotIn("help", state)
        partner = fields["partner_id"]
        self.assertEqual((partner["relation"], partner["context"], partner["domain"]), ("res.partner", {}, []))
        self.assertEqual(fields["amount_total"]["aggregator"], "sum")
        self.assertEqual(fields["amount_total"]["currency_field"], "currency_id")
        lines = self.execute("sale.order", "fields_get", [["order_line"]], {"attributes": ["relation_field", "type"]})
        self.assertEqual(lines, {"order_line": {"relation_field": "order_id", "type": "one2many"}})
        self.assertEqual(self.execute("sale.order", "fields_get", [["name"]], {"attributes": []}), {"name": {}})


class DomainTest(OdooTest):
    def test_comparisons(self):
        cases = [
            ([["amount_total", ">", 250000]], [1, 2]),
            ([["amount_total", ">=", 250000]], [1, 2, 4]),
            ([["amount_total", "<", 250000]], [3, 5]),
            ([["amount_total", "<=", 75000]], [3, 5]),
            ([["state", "=", "sale"]], [1, 4]),
            ([["state", "!=", "sale"]], [2, 3, 5]),
            ([["state", "in", ["draft", "sent"]]], [2, 5]),
            ([["state", "not in", ["draft", "sent"]]], [1, 3, 4]),
            ([["validity_date", "<", "2026-12-31"]], [4]),
            ([["validity_date", "=", False]], [2, 5]),
            ([["validity_date", "!=", False]], [1, 3, 4]),
            ([["user_id", "=?", False]], [1, 2, 3, 4, 5]),
            ([["user_id", "=?", 6]], [1, 4]),
        ]
        for domain, expected in cases:
            with self.subTest(domain=domain):
                self.assertEqual(self.search("sale.order", domain), expected)

    def test_null_semantics(self):
        self.assertEqual(self.search("sale.order", [["note", "!=", "Entrega en faena"]]), [1, 3, 4, 5])
        self.assertEqual(self.search("sale.order", [["note", "=", False]]), [1, 3, 4, 5])
        self.assertEqual(self.search("sale.order", [["user_id", "!=", 6]]), [2, 3, 5])
        self.assertEqual(self.search("sale.order", [["user_id", "not in", [6, 2]]]), [3, 5])
        self.assertEqual(self.search("sale.order", [["user_id", "in", [6, False]]]), [1, 3, 4])
        self.assertEqual(self.search("sale.order", [["user_id", "in", []]]), [])
        self.assertEqual(self.search("sale.order", [["user_id", "not in", []]]), [1, 2, 3, 4, 5])
        self.assertEqual(self.search("sale.order", [["user_id", ">", 2]]), [1, 4, 5])
        self.assertEqual(self.search("sale.order", [["amount_total", "=", 0]]), [3])
        self.assertEqual(self.search("res.partner", [["customer_rank", "<", 1]], order="id"), [2, 5])
        self.assertEqual(self.search("res.partner", [["city", "=", ""]], order="id"), [2, 5])

    def test_like_family(self):
        cases = [
            ([["name", "like", "Austral"]], [1]),
            ([["name", "like", "austral"]], []),
            ([["name", "ilike", "austral"]], [1]),
            ([["name", "=like", "F%"]], [1]),
            ([["name", "=ilike", "f%spa"]], [1]),
            ([["name", "ilike", "r_jas"]], [2]),
            ([["name", "not ilike", "a"]], []),
            ([["city", "not ilike", "arenas"]], [2, 3, 5]),
            ([["name", "ilike", ""]], [1, 2, 3, 5]),
            ([["name", "not =ilike", "%ltda"]], [1, 2, 5]),
        ]
        for domain, expected in cases:
            with self.subTest(domain=domain):
                self.assertEqual(self.search("res.partner", domain, order="id"), expected)

    def test_logic(self):
        self.assertEqual(self.search("sale.order", ["|", ["state", "=", "draft"], ["state", "=", "sent"]]), [2, 5])
        self.assertEqual(self.search("sale.order", [["state", "=", "sale"], ["user_id", "=", 6]]), [1, 4])
        self.assertEqual(self.search("sale.order", ["&", ["state", "=", "sale"], ["amount_total", ">", 300000]]),
                         [1])
        self.assertEqual(self.search("sale.order", ["!", ["state", "=", "sale"]]), [2, 3, 5])
        self.assertEqual(self.search("sale.order", ["|", ["state", "=", "draft"], "&", ["state", "=", "sale"],
                                                    ["amount_total", "<", 300000]]), [2, 4])
        self.assertEqual(self.search("sale.order", ["|", ["state", "=", "draft"], ["state", "=", "sale"],
                                                    ["user_id", "=", 2]]), [2])

    def test_relational_conditions(self):
        self.assertEqual(self.search("sale.order", [["partner_id", "=", 3]]), [2, 3])
        self.assertEqual(self.search("sale.order", [["partner_id", "ilike", "austral"]]), [1, 4])
        self.assertEqual(self.search("sale.order", [["partner_id", "=", "Minera Cordillera Ltda"]]), [2, 3])
        self.assertEqual(self.search("sale.order", [["partner_id.city", "=", "Calama"]]), [2, 3])
        self.assertEqual(self.search("sale.order", [["partner_id.parent_id.name", "ilike", "ferre"]]), [4])
        self.assertEqual(self.search("sale.order", [["order_line.product_id", "=", 11]]), [1, 4])
        self.assertEqual(self.search("sale.order", [["order_line", "any", [["price_unit", ">", 10000]]]]), [2])
        self.assertEqual(self.search("sale.order", [["order_line", "not any", []]]), [3, 5])
        self.assertEqual(self.search("res.partner", [["category_id", "in", [2]]]), [3])
        self.assertEqual(self.search("res.partner", [["category_id.name", "=", "Clave"]], order="id"), [1, 3])
        self.assertEqual(self.search("res.partner", [["id", "child_of", 1]], order="id"), [1, 2])
        self.assertEqual(self.search("res.partner", [["id", "parent_of", 2]], order="id"), [1, 2])

    def test_datetimes(self):
        self.assertEqual(self.search("sale.order", [["date_order", ">=", "2026-12-15 23:30:00"]]), [2, 3])
        self.assertEqual(self.search("sale.order", [["date_order", "<", "2026-12-01"]]), [4, 5])
        self.assertEqual(self.search("sale.order", [["date_order", "<=", "2026-12-15"]]), [1, 2, 4, 5])
        self.assertEqual(self.search("sale.order", [["date_order", ">", "2026-12-15"]]), [3])

    def test_active_test(self):
        self.assertEqual(self.search("res.partner", [], order="id"), [1, 2, 3, 5])
        self.assertEqual(self.search("res.partner", [], order="id", context={"active_test": False}),
                         [1, 2, 3, 4, 5])
        self.assertEqual(self.search("res.partner", [["active", "=", False]]), [4])
        self.assertEqual(self.execute("res.partner", "search_count", [[]]), 4)
        self.assertEqual(self.search("sale.order", [["partner_id.active", "=", False]]), [5])

    def test_order_offset_limit(self):
        self.assertEqual(self.search("res.partner", []), [2, 5, 1, 3])
        self.assertEqual(self.search("sale.order", [], order="date_order desc"), [3, 2, 1, 4, 5])
        self.assertEqual(self.search("sale.order", [], order="user_id, id desc"), [2, 5, 4, 1, 3])
        self.assertEqual(self.search("sale.order", [], order="validity_date"), [4, 1, 3, 2, 5])
        self.assertEqual(self.search("sale.order", [], order="validity_date desc"), [2, 5, 3, 1, 4])
        self.assertEqual(self.search("sale.order", [], order="validity_date asc nulls first, id"), [2, 5, 4, 1, 3])
        self.assertEqual(self.search("sale.order", [], order="id", offset=1, limit=2), [2, 3])
        self.assertEqual(self.search("sale.order", [], order="id", limit=0), [1, 2, 3, 4, 5])
        self.assertEqual(self.execute("sale.order", "search_count", [[]], {"limit": 3}), 3)


class Json2Test(OdooTest):
    def post(self, path, body, headers=None):
        return self.client.post(path, body, dict(BEARER, **(headers or {})))

    def test_search_read(self):
        reply = self.post("/json/2/sale.order/search_read", {
            "domain": [["state", "=", "sale"]], "fields": ["name", "partner_id"], "order": "name desc", "limit": 1})
        self.assertEqual(reply.status, 200)
        self.assertEqual(reply.header("Content-Type"), "application/json; charset=utf-8")
        self.assertEqual(reply.json(), [{"id": 4, "name": "S00004", "partner_id": [2, "Ferretería Austral SpA, Ana Rojas"]}])

    def test_other_methods(self):
        self.assertEqual(self.post("/json/2/sale.order/search", {"domain": [], "order": "id"}).json(), [1, 2, 3, 4, 5])
        self.assertEqual(self.post("/json/2/sale.order/search_count", {"domain": [["state", "=", "sale"]]}).json(), 2)
        self.assertEqual(self.post("/json/2/res.partner/read", {"ids": [3], "fields": ["name"]}).json(),
                         [{"id": 3, "name": "Minera Cordillera Ltda"}])
        self.assertEqual(self.post("/json/2/res.partner/read", {"fields": ["name"]}).json(), [])
        self.assertEqual(self.post("/json/2/res.partner/fields_get", {"allfields": ["name"], "attributes": ["type"]})
                         .json(), {"name": {"type": "char"}})
        self.assertEqual(self.post("/json/2/res.partner/search", {"domain": [], "context": {"active_test": False},
                                                                  "order": "id"}).json(), [1, 2, 3, 4, 5])

    def test_database_header(self):
        self.assertEqual(self.post("/json/2/res.partner/search", {"domain": []},
                                   {"X-Odoo-Database": "demo"}).status, 200)
        reply = self.post("/json/2/res.partner/search", {"domain": []}, {"X-Odoo-Database": "nope"})
        self.assertEqual(reply.status, 404)
        self.assertEqual(reply.header("Content-Type"), "text/html; charset=utf-8")
        self.assertIn("No database is selected", reply.text)

    def error(self, reply, status, name, message):
        self.assertEqual(reply.status, status, reply.text)
        body = reply.json()
        self.assertEqual(list(body), ["name", "message", "arguments", "context", "debug"])
        self.assertEqual((body["name"], body["message"]), (name, message))
        return body

    def test_authentication(self):
        reply = self.client.post("/json/2/res.partner/search", {"domain": []})
        body = self.error(reply, 401, "werkzeug.exceptions.Unauthorized",
                          "User not authenticated, use an API Key with a Bearer Authorization header.")
        self.assertEqual(body["arguments"], [body["message"], 401])
        self.assertEqual(reply.header("WWW-Authenticate").lower(), "bearer")
        reply = self.post("/json/2/foo.bar/search", {"domain": []}, {"Authorization": "Bearer nope"})
        self.error(reply, 401, "werkzeug.exceptions.Unauthorized", "Invalid apikey")
        self.assertEqual(self.post("/json/2/res.partner/search_count", {"domain": []},
                                   {"Authorization": f"BEARER   {KEY}"}).json(), 4)

    def test_content_type(self):
        reply = self.post("/json/2/res.partner/search", "{}", {"Content-Type": "text/plain"})
        self.assertEqual(reply.status, 415)
        self.assertEqual(reply.header("Accept"), "application/json")
        self.assertIn("415 Unsupported Media Type", reply.text)

    def test_errors(self):
        self.error(self.post("/json/2/res.partner/search", "{bad"), 400, "werkzeug.exceptions.BadRequest",
                   "could not parse the body as json: Expecting property name enclosed in double quotes: "
                   "line 1 column 2 (char 1)")
        self.error(self.post("/json/2/foo.bar/search", {"domain": []}), 404, "werkzeug.exceptions.NotFound",
                   "the model 'foo.bar' does not exist")
        self.error(self.post("/json/2/res.partner/foo", {}), 404, "werkzeug.exceptions.NotFound",
                   "The method 'res.partner.foo' does not exist")
        self.error(self.post("/json/2/res.partner/_search", {}), 403, "odoo.exceptions.AccessError",
                   "Private methods (such as 'res.partner._search') cannot be called remotely.")
        self.error(self.post("/json/2/res.partner/search", {}), 422, "werkzeug.exceptions.UnprocessableEntity",
                   "missing a required argument: 'domain'")
        self.error(self.post("/json/2/res.partner/search", {"domain": [], "foo": 1}), 422,
                   "werkzeug.exceptions.UnprocessableEntity", "got an unexpected keyword argument 'foo'")
        self.error(self.post("/json/2/res.partner/search_read", {"ids": [1]}), 422,
                   "werkzeug.exceptions.UnprocessableEntity", "cannot call res.partner.search_read with ids")
        body = self.error(self.post("/json/2/res.partner/search", {"domain": [["bad field", "=", "foo"]]}), 500,
                          "builtins.ValueError",
                          "Invalid field res.partner.bad field in condition ('bad field', '=', 'foo')")
        self.assertEqual(body["arguments"], [body["message"]])
        self.error(self.post("/json/2/res.partner/search", {"domain": [], "order": "name sideways"}), 422,
                   "odoo.exceptions.UserError",
                   'Invalid "order" specified (name sideways). A valid "order" specification is a comma-separated '
                   "list of valid field names (optionally followed by asc/desc for the direction)")
        reply = self.client.get("/json/2/res.partner/search", BEARER)
        self.error(reply, 404, "werkzeug.exceptions.NotFound", "Did you mean POST /json/2/<model>/<method>?")

    def test_version_routes(self):
        for path in ("/web/version", "/json/version"):
            self.assertEqual(self.client.get(path).json(),
                             {"version_info": [19, 0, 0, "final", 0, ""], "version": "19.0"})

    def test_unknown_path(self):
        reply = self.client.get("/nope")
        self.assertEqual(reply.status, 404)
        self.assertIn("<title>404 Not Found</title>", reply.text)


class Odoo17Test(OdooTest):
    version = "17.0"

    def test_error_envelope(self):
        error = self.execute_error("res.partner", "search", [[["nope", "=", 1]]])
        self.assertEqual(error["code"], 200)
        self.assertEqual(list(error["data"]), ["name", "debug", "message", "arguments", "context"])
        self.assertEqual(error["data"]["message"], "Invalid field res.partner.nope in leaf ('nope', '=', 1)")

    def test_null_numbers_are_not_zero(self):
        self.assertEqual(self.search("res.partner", [["customer_rank", "=", 0]]), [5])
        self.assertEqual(self.search("sale.order", [["amount_total", "=", 0]]), [])

    def test_operators_and_dates(self):
        error = self.execute_error("res.partner", "search", [[["name", "not =like", "F%"]]])
        self.assertEqual(error["data"]["name"], "builtins.ValueError")
        self.assertEqual(self.search("sale.order", [["date_order", "<=", "2026-12-15"]]), [1, 4, 5])

    def test_no_json2(self):
        reply = self.client.post("/json/2/res.partner/search", {"domain": []}, BEARER)
        self.assertEqual(reply.status, 404)
        self.assertIn("text/html", reply.header("Content-Type"))

    def test_fields_get_attributes(self):
        fields = self.execute("sale.order", "fields_get", [["amount_total"]])
        self.assertEqual(fields["amount_total"]["group_operator"], "sum")
        self.assertNotIn("groupable", fields["amount_total"])
        self.assertEqual(self.call("common", "version")["result"]["server_version_info"][0], 17)


class LargeDatasetTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = Path(tempfile.mkdtemp())
        (cls.folder / "schema.json").write_text(json.dumps({"models": {"stock.move": {"fields": {
            "reference": {"type": "char"}, "product_uom_qty": {"type": "float"},
            "date": {"type": "datetime"},
            "state": {"type": "selection", "selection": [["draft", "Nuevo"], ["done", "Hecho"]]}}}}}))
        write_jsonl(cls.folder / "stock.move.jsonl", (
            {"id": i, "reference": f"WH/OUT/{i:06d}", "product_uom_qty": i % 97,
             "date": f"2026-{1 + i % 12:02d}-{1 + i % 28:02d} 10:00:00", "state": "done" if i % 3 else "draft"}
            for i in range(1, 100_001)))
        cls.app = odoo.OdooApp(cls.folder)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.folder)

    def test_page_answers_fast(self):
        started = time.perf_counter()
        rows = self.app.call_kw("stock.move", "search_read", [[["state", "=", "done"], ["product_uom_qty", ">", 10]]],
                                {"fields": ["reference", "date"], "order": "date desc, id", "limit": 500,
                                 "offset": 1000})
        self.assertLess(time.perf_counter() - started, 1.0)
        self.assertEqual(len(rows), 500)
        self.assertEqual(self.app.call_kw("stock.move", "search_count", [[["state", "=", "draft"]]], {}), 33333)


if __name__ == "__main__":
    unittest.main()
