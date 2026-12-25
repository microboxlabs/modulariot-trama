import base64
import hashlib
import hmac
import shutil
import tempfile
import time
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

from support import FIXTURES, Client, ServerTest, write_jsonl

from servers import common, salesforce, soql

NOW = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)
FORM = {"Content-Type": "application/x-www-form-urlencoded"}
CREDENTIALS = "grant_type=client_credentials&client_id=trama-demo&client_secret=demo-secret"


class SalesforceTest(ServerTest):
    clock = [NOW]
    batch_size = 2000

    @classmethod
    def make_app(cls):
        cls.clock = [NOW]
        return salesforce.SalesforceApp(FIXTURES / "salesforce", now=lambda: cls.clock[0],
                                        batch_size=cls.batch_size)

    def token(self) -> str:
        reply = self.client.post("/services/oauth2/token", CREDENTIALS, FORM)
        self.assertEqual(reply.status, 200, reply.text)
        return reply.json()["access_token"]

    def auth(self) -> dict:
        if not hasattr(self, "_auth"):
            self._auth = {"Authorization": "Bearer " + self.token()}
        return self._auth

    def get(self, path: str, status: int = 200, headers: dict | None = None):
        reply = self.client.get(path, headers=dict(self.auth(), **(headers or {})))
        self.assertEqual(reply.status, status, reply.text)
        return reply.json()

    def query(self, text: str, status: int = 200, headers: dict | None = None):
        return self.get("/services/data/v62.0/query?q=" + quote(text), status, headers)

    def names(self, text: str) -> list[str]:
        return [r["Name"] for r in self.query(text)["records"]]

    def query_error(self, text: str) -> dict:
        body = self.query(text, 400)
        self.assertEqual(len(body), 1)
        return body[0]


class OAuthTest(SalesforceTest):
    def test_client_credentials_in_form(self):
        reply = self.client.post("/services/oauth2/token", CREDENTIALS, FORM)
        body = reply.json()
        base = f"http://{self.client.host}:{self.client.port}"
        self.assertEqual(body["instance_url"], base)
        self.assertEqual(body["token_type"], "Bearer")
        self.assertTrue(body["issued_at"].isdigit())
        self.assertTrue(body["id"].startswith(base + "/id/00D"))
        expected = base64.b64encode(hmac.new(b"demo-secret", (body["id"] + body["issued_at"]).encode(),
                                             hashlib.sha256).digest()).decode()
        self.assertEqual(body["signature"], expected)
        self.assertNotIn("expires_in", body)

    def test_client_credentials_with_basic_auth(self):
        basic = "Basic " + base64.b64encode(b"trama-demo:demo-secret").decode()
        reply = self.client.post("/services/oauth2/token", "grant_type=client_credentials",
                                 dict(FORM, Authorization=basic))
        self.assertEqual(reply.status, 200)

    def test_token_errors(self):
        cases = {
            "grant_type=client_credentials&client_id=trama-demo&client_secret=bad": "invalid_client",
            "grant_type=client_credentials&client_id=other&client_secret=demo-secret": "invalid_client_id",
            "grant_type=password&client_id=trama-demo&client_secret=demo-secret": "unsupported_grant_type",
            "client_id=trama-demo&client_secret=demo-secret": "unsupported_grant_type",
        }
        for body, error in cases.items():
            with self.subTest(body=body):
                reply = self.client.post("/services/oauth2/token", body, FORM)
                self.assertEqual(reply.status, 400)
                self.assertEqual(reply.json()["error"], error)
                self.assertTrue(reply.json()["error_description"])

    def test_missing_or_unknown_token(self):
        for headers in ({}, {"Authorization": "Bearer nope"}):
            reply = self.client.get("/services/data/v62.0/sobjects", headers=headers)
            self.assertEqual(reply.status, 401)
            self.assertEqual(reply.json(), [{"message": "Session expired or invalid",
                                             "errorCode": "INVALID_SESSION_ID"}])
            self.assertEqual(reply.header("WWW-Authenticate"), "Token")

    def test_unknown_auth_scheme(self):
        reply = self.client.get("/services/data/v62.0/sobjects", headers={"Authorization": "Foo bar"})
        self.assertEqual(reply.status, 401)
        self.assertEqual(reply.json()[0]["errorCode"], "INVALID_AUTH_HEADER")

    def test_token_expires(self):
        headers = {"Authorization": "Bearer " + self.token()}
        self.assertEqual(self.client.get("/services/data/v62.0/limits", headers=headers).status, 200)
        self.clock[0] = NOW + timedelta(hours=2, seconds=1)
        try:
            reply = self.client.get("/services/data/v62.0/limits", headers=headers)
        finally:
            self.clock[0] = NOW
        self.assertEqual(reply.status, 401)
        self.assertEqual(reply.json()[0]["errorCode"], "INVALID_SESSION_ID")

    def test_oauth_scheme_is_accepted(self):
        reply = self.client.get("/services/data/v62.0/limits", headers={"Authorization": "OAuth " + self.token()})
        self.assertEqual(reply.status, 200)


class DiscoveryTest(SalesforceTest):
    def test_versions_need_no_token(self):
        reply = self.client.get("/services/data/")
        self.assertEqual(reply.status, 200)
        versions = reply.json()
        self.assertEqual(versions[-1], {"label": "Winter '25", "url": "/services/data/v62.0", "version": "62.0"})
        self.assertEqual(versions[0]["version"], "31.0")
        self.assertIsNone(reply.header("Sforce-Limit-Info"))

    def test_unknown_version(self):
        reply = self.client.get("/services/data/v99.0/sobjects")
        self.assertEqual(reply.status, 404)
        self.assertEqual(reply.json()[0]["errorCode"], "NOT_FOUND")

    def test_resources(self):
        body = self.get("/services/data/v62.0/")
        self.assertEqual(body["sobjects"], "/services/data/v62.0/sobjects")
        self.assertEqual(body["query"], "/services/data/v62.0/query")

    def test_global_describe(self):
        body = self.get("/services/data/v62.0/sobjects")
        names = [o["name"] for o in body["sobjects"]]
        self.assertEqual(names, ["User", "Account", "Opportunity"])
        account = body["sobjects"][1]
        self.assertEqual(account["keyPrefix"], "001")
        self.assertTrue(account["queryable"])
        self.assertEqual(account["urls"]["describe"], "/services/data/v62.0/sobjects/Account/describe")

    def test_describe_fields(self):
        body = self.get("/services/data/v62.0/sobjects/Opportunity/describe")
        self.assertEqual(body["name"], "Opportunity")
        fields = {f["name"]: f for f in body["fields"]}
        self.assertEqual(fields["Id"]["type"], "id")
        self.assertFalse(fields["Id"]["nillable"])
        self.assertEqual(fields["AccountId"]["referenceTo"], ["Account"])
        self.assertEqual(fields["AccountId"]["relationshipName"], "Account")
        self.assertEqual(fields["AccountId"]["length"], 18)
        self.assertEqual(fields["Name"]["length"], 120)
        self.assertEqual((fields["Amount"]["precision"], fields["Amount"]["scale"]), (18, 2))
        self.assertEqual(fields["Amount"]["soapType"], "xsd:double")
        self.assertFalse(fields["IsWon"]["nillable"])
        self.assertEqual(fields["CloseDate"]["type"], "date")
        stages = fields["StageName"]["picklistValues"]
        self.assertEqual(stages[0], {"active": True, "defaultValue": False, "label": "Prospección",
                                     "validFor": None, "value": "Prospecting"})
        for f in body["fields"]:
            for key in ("name", "label", "type", "nillable", "referenceTo", "relationshipName", "length",
                        "precision", "scale", "picklistValues"):
                self.assertIn(key, f)

    def test_describe_unknown_object(self):
        body = self.get("/services/data/v62.0/sobjects/Nope__c/describe", 404)
        self.assertEqual(body[0]["errorCode"], "NOT_FOUND")

    def test_limits_and_usage_header(self):
        first = self.client.get("/services/data/v62.0/limits", headers=self.auth())
        second = self.client.get("/services/data/v62.0/limits", headers=self.auth())
        used_first = int(first.header("Sforce-Limit-Info").split("=")[1].split("/")[0])
        self.assertRegex(second.header("Sforce-Limit-Info"), r"^api-usage=\d+/15000$")
        self.assertEqual(second.header("Sforce-Limit-Info"), f"api-usage={used_first + 1}/15000")
        daily = second.json()["DailyApiRequests"]
        self.assertEqual(daily["Max"], 15000)
        self.assertEqual(daily["Remaining"], 15000 - used_first - 1)

    def test_record_by_id(self):
        body = self.get("/services/data/v62.0/sobjects/Account/0015f000000001TrmA?fields=Name,Industry")
        self.assertEqual(body["Name"], "Ferretería Los Andes")
        self.assertEqual(body["attributes"]["type"], "Account")


class QueryFormatTest(SalesforceTest):
    def test_record_shape(self):
        body = self.query("SELECT Id, Name, Amount, CloseDate, CreatedDate, IsWon, Account.Name, Owner.Name "
                          "FROM Opportunity WHERE Name = 'Renovación 2026'")
        self.assertEqual((body["totalSize"], body["done"]), (1, True))
        record = body["records"][0]
        self.assertEqual(record["attributes"], {"type": "Opportunity",
                                                "url": "/services/data/v62.0/sobjects/Opportunity/0065f000000001TrmA"})
        self.assertEqual(record["Amount"], 15000000.0)
        self.assertEqual(record["CloseDate"], "2026-03-31")
        self.assertEqual(record["CreatedDate"], "2026-01-05T10:00:00.000+0000")
        self.assertIs(record["IsWon"], True)
        self.assertEqual(record["Account"]["attributes"]["type"], "Account")
        self.assertEqual(record["Account"]["Name"], "Ferretería Los Andes")
        self.assertEqual(record["Owner"]["Name"], "Camila Soto")
        self.assertEqual(list(record), ["attributes", "Id", "Name", "Amount", "CloseDate", "CreatedDate", "IsWon",
                                        "Account", "Owner"])

    def test_null_relationship_is_null(self):
        record = self.query("SELECT Name, Account.Name FROM Opportunity WHERE Name = 'Sin cuenta'")["records"][0]
        self.assertIsNone(record["Account"])

    def test_names_are_case_insensitive_and_canonical(self):
        record = self.query("select name, owner.name from account where name = 'BANCO AUSTRAL'")["records"][0]
        self.assertEqual(list(record), ["attributes", "Name", "Owner"])
        self.assertIsNone(record["Owner"])

    def test_count(self):
        self.assertEqual(self.query("SELECT COUNT() FROM Opportunity WHERE IsClosed = false"),
                         {"totalSize": 3, "done": True, "records": []})

    def test_aggregate_with_group_by(self):
        body = self.query("SELECT StageName, COUNT(Id) n, SUM(Amount) FROM Opportunity GROUP BY StageName")
        rows = {r["StageName"]: r for r in body["records"]}
        self.assertEqual(rows["Prospecting"]["n"], 2)
        self.assertEqual(rows["Prospecting"]["expr0"], 500000.0)
        self.assertEqual(rows["Prospecting"]["attributes"], {"type": "AggregateResult"})

    def test_query_all(self):
        body = self.get("/services/data/v62.0/queryAll?q=" + quote("SELECT Id FROM Account"))
        self.assertEqual(body["totalSize"], 4)


class WhereTest(SalesforceTest):
    def test_equality_ignores_case(self):
        self.assertEqual(self.names("SELECT Name FROM Account WHERE Name = 'FERRETERÍA LOS ANDES'"),
                         ["Ferretería Los Andes"])

    def test_not_equal_includes_nulls(self):
        self.assertEqual(self.names("SELECT Name FROM Account WHERE Industry != 'Retail'"),
                         ["Comercial Pacífico", "andes digital", "Banco Austral"])
        self.assertEqual(self.names("SELECT Name FROM Account WHERE Industry <> 'Retail'"),
                         ["Comercial Pacífico", "andes digital", "Banco Austral"])

    def test_null_comparisons(self):
        self.assertEqual(self.names("SELECT Name FROM Account WHERE Industry = null"), ["Banco Austral"])
        self.assertEqual(len(self.names("SELECT Name FROM Account WHERE Industry != null")), 3)

    def test_ordering_operators_skip_nulls(self):
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE Amount < 3000000"), ["Sin cuenta"])
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE Amount <= 3000000"),
                         ["Piloto sensores", "Sin cuenta"])
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE Amount > 8200000.5"), ["Renovación 2026"])
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE Amount >= 8200000.5"),
                         ["Renovación 2026", "Ampliación bodega"])

    def test_like(self):
        self.assertEqual(self.names("SELECT Name FROM Account WHERE Name LIKE '%andes%'"),
                         ["Ferretería Los Andes", "andes digital"])
        self.assertEqual(self.names("SELECT Name FROM Account WHERE Name LIKE 'Banco _ustral'"), ["Banco Austral"])
        self.assertEqual(self.names("SELECT Name FROM Account WHERE Name LIKE 'banco'"), [])

    def test_in_and_not_in(self):
        self.assertEqual(self.names("SELECT Name FROM Account WHERE Industry IN ('Retail', 'technology')"),
                         ["Ferretería Los Andes", "andes digital"])
        self.assertEqual(self.names("SELECT Name FROM Account WHERE Industry IN ('Retail', null)"),
                         ["Ferretería Los Andes", "Banco Austral"])
        self.assertEqual(self.names("SELECT Name FROM Account WHERE Industry NOT IN ('Retail', 'Technology')"),
                         ["Comercial Pacífico", "Banco Austral"])
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE AccountId IN ('0015f000000004TrmA')"),
                         ["Línea de crédito"])

    def test_logic(self):
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE IsClosed = true AND IsWon = false"),
                         ["Piloto sensores"])
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE StageName = 'Closed Won' OR Amount = null"),
                         ["Renovación 2026", "Línea de crédito"])
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE IsClosed = false AND "
                                    "(Amount = null OR Amount < 1000000)"), ["Línea de crédito", "Sin cuenta"])
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE NOT IsClosed = false"),
                         ["Renovación 2026", "Piloto sensores"])
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE NOT (IsClosed = false OR Amount > 5000000)"),
                         ["Piloto sensores"])

    def test_relationship_filter(self):
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE Account.Industry = 'Retail' "
                                    "AND Owner.Name LIKE 'Diego%'"), ["Ampliación bodega"])

    def test_dates_and_datetimes(self):
        self.assertEqual(self.names("SELECT Name FROM Opportunity WHERE CloseDate > 2026-12-01"),
                         ["Ampliación bodega", "Línea de crédito"])
        self.assertEqual(self.names("SELECT Name FROM Account WHERE CreatedDate >= 2026-12-20T18:30:00Z"),
                         ["andes digital", "Banco Austral"])
        self.assertEqual(self.names("SELECT Name FROM Account WHERE CreatedDate < 2025-11-02T10:00:00+01:00"),
                         ["Ferretería Los Andes"])
        self.assertEqual(self.names("SELECT Name FROM Account WHERE CreatedDate < 2025-11-02T10:00:01+01:00"),
                         ["Ferretería Los Andes", "Comercial Pacífico"])

    def test_date_literals(self):
        cases = {
            "CreatedDate = TODAY": ["Sin cuenta"],
            "CreatedDate = YESTERDAY": ["Línea de crédito"],
            "CreatedDate = LAST_N_DAYS:1": ["Línea de crédito", "Sin cuenta"],
            "CreatedDate > LAST_N_DAYS:400": [],
            "CloseDate = THIS_YEAR": ["Renovación 2026", "Ampliación bodega"],
            "CloseDate = LAST_YEAR": ["Piloto sensores"],
            "CloseDate = THIS_QUARTER": ["Ampliación bodega"],
            "CloseDate > THIS_QUARTER": ["Línea de crédito"],
            "CloseDate < THIS_YEAR": ["Piloto sensores"],
            "CreatedDate = THIS_YEAR AND CloseDate >= THIS_QUARTER": ["Ampliación bodega", "Línea de crédito"],
        }
        for condition, expected in cases.items():
            with self.subTest(condition=condition):
                self.assertEqual(self.names(f"SELECT Name FROM Opportunity WHERE {condition}"), expected)

    def test_order_by(self):
        self.assertEqual(self.names("SELECT Name FROM Opportunity ORDER BY Amount"),
                         ["Línea de crédito", "Sin cuenta", "Piloto sensores", "Ampliación bodega", "Renovación 2026"])
        self.assertEqual(self.names("SELECT Name FROM Opportunity ORDER BY Amount DESC"),
                         ["Línea de crédito", "Renovación 2026", "Ampliación bodega", "Piloto sensores", "Sin cuenta"])
        self.assertEqual(self.names("SELECT Name FROM Opportunity ORDER BY Amount DESC NULLS LAST")[-1],
                         "Línea de crédito")
        self.assertEqual(self.names("SELECT Name FROM Opportunity ORDER BY Owner.Name ASC, Name DESC"),
                         ["Renovación 2026", "Piloto sensores", "Sin cuenta", "Ampliación bodega", "Línea de crédito"])
        self.assertEqual(self.names("SELECT Name FROM Account ORDER BY Name"),
                         ["andes digital", "Banco Austral", "Comercial Pacífico", "Ferretería Los Andes"])

    def test_limit_and_offset(self):
        self.assertEqual(self.names("SELECT Name FROM Opportunity ORDER BY Name LIMIT 2"),
                         ["Ampliación bodega", "Línea de crédito"])
        body = self.query("SELECT Name FROM Opportunity ORDER BY Name LIMIT 2 OFFSET 3")
        self.assertEqual([r["Name"] for r in body["records"]], ["Renovación 2026", "Sin cuenta"])
        self.assertNotIn("nextRecordsUrl", body)

    def test_offset_maximum(self):
        error = self.query_error("SELECT Name FROM Account OFFSET 2001")
        self.assertEqual(error["errorCode"], "NUMBER_OUTSIDE_VALID_RANGE")
        self.assertEqual(error["message"], "Maximum SOQL offset allowed for apiName Account is 2000")


class QueryErrorTest(SalesforceTest):
    def test_malformed_query_points_at_token(self):
        error = self.query_error("SELECT Name FROM Account WHERE Name = 'x' AND")
        self.assertEqual(error["errorCode"], "MALFORMED_QUERY")
        self.assertEqual(error["message"], "\nSELECT Name FROM Account WHERE Name = 'x' AND\n"
                                           + " " * 45 + "^\nERROR at Row:1:Column:46\nunexpected token: <EOF>")

    def test_and_or_need_parentheses(self):
        error = self.query_error("SELECT Name FROM Account WHERE Name = 'a' AND Name = 'b' OR Name = 'c'")
        self.assertEqual(error["errorCode"], "MALFORMED_QUERY")
        self.assertTrue(error["message"].endswith("unexpected token: 'OR'"))

    def test_unknown_field(self):
        error = self.query_error("SELECT Id, Nme FROM Account")
        self.assertEqual(error["errorCode"], "INVALID_FIELD")
        self.assertTrue(error["message"].startswith("\nSELECT Id, Nme FROM Account\n           ^\n"
                                                    "ERROR at Row:1:Column:12\nNo such column 'Nme' on entity "
                                                    "'Account'."))

    def test_unknown_relationship(self):
        error = self.query_error("SELECT Boss.Name FROM Account")
        self.assertEqual(error["errorCode"], "INVALID_FIELD")
        self.assertIn("Didn't understand relationship 'Boss' in field path.", error["message"])

    def test_unknown_object(self):
        error = self.query_error("SELECT Id FROM Cuenta")
        self.assertEqual(error["errorCode"], "INVALID_TYPE")
        self.assertIn("sObject type 'Cuenta' is not supported.", error["message"])

    def test_value_types(self):
        cases = {
            "SELECT Id FROM Opportunity WHERE CloseDate > '2026-01-01'": "must be of type date and should not",
            "SELECT Id FROM Opportunity WHERE CreatedDate > 2026-01-01": "must be of type dateTime",
            "SELECT Id FROM Opportunity WHERE Amount > '5'": "must be of type double",
            "SELECT Id FROM Opportunity WHERE Name = 5": "must be of type string and should be enclosed",
            "SELECT Id FROM Opportunity WHERE IsWon = 'true'": "must be of type boolean",
        }
        for text, fragment in cases.items():
            with self.subTest(text=text):
                error = self.query_error(text)
                self.assertEqual(error["errorCode"], "INVALID_FIELD")
                self.assertIn(fragment, error["message"])

    def test_invalid_id(self):
        error = self.query_error("SELECT Id FROM Account WHERE Id = 'abc'")
        self.assertEqual(error["errorCode"], "INVALID_QUERY_FILTER_OPERATOR")

    def test_first_token_error_has_no_pointer(self):
        error = self.query_error("SELEC Id FROM Account")
        self.assertEqual(error["message"], "unexpected token: 'SELEC'")


class PagingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = Path(tempfile.mkdtemp())
        (cls.folder / "schema.json").write_text(
            '{"objects": {"Account": {"label": "Account", "fields": {"Id": {"type": "id"}, '
            '"Name": {"type": "string"}, "NumberOfEmployees": {"type": "int"}}}}}')
        write_jsonl(cls.folder / "Account.jsonl", (
            {"Id": f"001{i:012d}AAA", "Name": f"Cuenta {i:06d}", "NumberOfEmployees": i % 50}
            for i in range(100_000)))
        cls.app = salesforce.SalesforceApp(cls.folder)
        cls.app.quiet = True
        cls.server = common.Server(cls.app).start_background()
        cls.client = Client(cls.server)
        token = cls.client.post("/services/oauth2/token", CREDENTIALS, FORM).json()["access_token"]
        cls.auth = {"Authorization": "Bearer " + token}

    @classmethod
    def tearDownClass(cls):
        cls.server.stop()
        shutil.rmtree(cls.folder)

    def get(self, path: str, headers: dict | None = None):
        reply = self.client.get(path, headers=dict(self.auth, **(headers or {})))
        self.assertEqual(reply.status, 200, reply.text)
        return reply.json()

    def test_batches_of_2000_with_next_records_url(self):
        body = self.get("/services/data/v62.0/query?q=" + quote(
            "SELECT Id, Name FROM Account WHERE NumberOfEmployees < 3"))
        self.assertEqual(body["totalSize"], 6000)
        seen = []
        batches = 0
        while True:
            batches += 1
            self.assertEqual(body["totalSize"], 6000)
            self.assertLessEqual(len(body["records"]), 2000)
            seen.extend(r["Id"] for r in body["records"])
            if body["done"]:
                self.assertNotIn("nextRecordsUrl", body)
                break
            self.assertRegex(body["nextRecordsUrl"], r"^/services/data/v62\.0/query/01g[0-9A-Za-z]{15}-\d+$")
            body = self.get(body["nextRecordsUrl"])
        self.assertEqual(batches, 3)
        self.assertEqual(len(set(seen)), 6000)

    def test_batch_size_header(self):
        body = self.get("/services/data/v62.0/query?q=" + quote("SELECT Id FROM Account"),
                        {"Sforce-Query-Options": "batchSize=500"})
        self.assertEqual(len(body["records"]), 500)
        self.assertTrue(body["nextRecordsUrl"].endswith("-500"))

    def test_invalid_locators(self):
        for locator, extended in (("bogus", "INVALID_QUERY_LOCATOR_FORMAT"),
                                  ("01g000000000000AAA-2000", "QUERY_LOCATOR_NOT_FOUND")):
            reply = self.client.get("/services/data/v62.0/query/" + locator, headers=self.auth)
            self.assertEqual(reply.status, 400)
            body = reply.json()[0]
            self.assertEqual(body["errorCode"], "INVALID_QUERY_LOCATOR")
            self.assertEqual(body["extendedErrorDetails"][0]["extendedErrorCode"], extended)

    def test_page_of_100k_rows_answers_fast(self):
        started = time.perf_counter()
        body = self.get("/services/data/v62.0/query?q=" + quote(
            "SELECT Id, Name, NumberOfEmployees FROM Account WHERE Name LIKE 'Cuenta 0%' ORDER BY Name DESC"))
        self.assertLess(time.perf_counter() - started, 1.0)
        self.assertEqual(body["totalSize"], 100_000)
        self.assertEqual(body["records"][0]["Name"], "Cuenta 099999")


class DateLiteralTest(unittest.TestCase):
    def test_ranges(self):
        today = date(2026, 12, 23)
        self.assertEqual(soql.date_literal_range("LAST_N_DAYS", 30, today), (date(2026, 11, 23), today))
        self.assertEqual(soql.date_literal_range("THIS_QUARTER", None, today), (date(2026, 10, 1), date(2026, 12, 31)))
        self.assertEqual(soql.date_literal_range("LAST_QUARTER", None, today), (date(2026, 7, 1), date(2026, 9, 30)))
        self.assertEqual(soql.date_literal_range("THIS_WEEK", None, today), (date(2026, 12, 20), date(2026, 12, 26)))
        self.assertEqual(soql.date_literal_range("LAST_MONTH", None, today), (date(2026, 11, 1), date(2026, 11, 30)))
        self.assertEqual(soql.date_literal_range("NEXT_N_DAYS", 3, today), (date(2026, 12, 24), date(2026, 12, 26)))
        self.assertEqual(soql.date_literal_range("LAST_YEAR", None, today), (date(2025, 1, 1), date(2025, 12, 31)))


if __name__ == "__main__":
    unittest.main()
