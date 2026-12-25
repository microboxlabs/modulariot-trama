import shutil
import tempfile
import time
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import quote, urlsplit

from support import FIXTURES, Client, ServerTest, basic, write_jsonl

from servers import common, sap

ROOT = "/sap/opu/odata/sap/"
SO = ROOT + "API_SALES_ORDER_SRV/"
AUTH = {"Authorization": basic("TRAMA_DEMO", "demo-secret")}
JSON = dict(AUTH, Accept="application/json")
NS = {
    "edmx": "http://schemas.microsoft.com/ado/2007/06/edmx",
    "edm": "http://schemas.microsoft.com/ado/2008/09/edm",
    "sap": "http://www.sap.com/Protocols/SAPData",
    "m": "http://schemas.microsoft.com/ado/2007/08/dataservices/metadata",
    "d": "http://schemas.microsoft.com/ado/2007/08/dataservices",
    "atom": "http://www.w3.org/2005/Atom",
}


def q(text: str) -> str:
    return quote(text, safe="$=&,'()")


class SapTest(ServerTest):
    page_size = 5000

    @classmethod
    def make_app(cls):
        return sap.SapApp(FIXTURES / "sap", page_size=cls.page_size)

    def get_json(self, path: str, status: int = 200):
        reply = self.client.get(path, headers=JSON)
        self.assertEqual(reply.status, status, reply.text)
        return reply.json()

    def results(self, path: str) -> list[dict]:
        return self.get_json(path)["d"]["results"]

    def error(self, path: str, status: int) -> dict:
        return self.get_json(path, status)["error"]


class LogonTest(SapTest):
    def test_missing_credentials_get_basic_challenge(self):
        reply = self.client.get(SO)
        self.assertEqual(reply.status, 401)
        self.assertTrue(reply.header("WWW-Authenticate").startswith('Basic realm="SAP NetWeaver Application Server'))

    def test_wrong_password(self):
        reply = self.client.get(SO, headers={"Authorization": basic("TRAMA_DEMO", "nope")})
        self.assertEqual(reply.status, 401)

    def test_user_name_is_case_insensitive(self):
        reply = self.client.get(SO + "?$format=json", headers={"Authorization": basic("trama_demo", "demo-secret")})
        self.assertEqual(reply.status, 200)

    def test_client_100_is_accepted_and_others_rejected(self):
        self.assertEqual(self.client.get(SO + "?sap-client=100&$format=json", headers=AUTH).status, 200)
        self.assertEqual(self.client.get(SO + "?sap-client=200&$format=json", headers=AUTH).status, 401)
        self.assertEqual(self.client.get(SO + "?$format=json", headers=dict(AUTH, **{"sap-client": "300"})).status, 401)

    def test_csrf_token_fetch_and_write_rejected(self):
        reply = self.client.get(SO, headers=dict(JSON, **{"X-CSRF-Token": "Fetch"}))
        self.assertTrue(reply.header("x-csrf-token"))
        reply = self.client.post(SO + "A_SalesOrder", body={}, headers=AUTH)
        self.assertEqual(reply.status, 403)
        self.assertEqual(reply.header("x-csrf-token"), "Required")


class DocumentTest(SapTest):
    def test_service_document_json(self):
        body = self.get_json(SO)
        self.assertEqual(body, {"d": {"EntitySets": ["A_SalesOrder", "A_SalesOrderItem"]}})

    def test_service_document_xml_by_default(self):
        reply = self.client.get(SO, headers=AUTH)
        self.assertEqual(reply.status, 200)
        self.assertIn("application/atomsvc+xml", reply.header("Content-Type"))
        root = ET.fromstring(reply.body)
        hrefs = [c.get("href") for c in root.iter("{http://www.w3.org/2007/app}collection")]
        self.assertEqual(hrefs, ["A_SalesOrder", "A_SalesOrderItem"])

    def test_service_name_with_version_matrix(self):
        self.assertEqual(self.client.get(ROOT + "API_SALES_ORDER_SRV;v=0001/?$format=json", headers=AUTH).status, 200)
        rows = self.results(ROOT + "API_OUTBOUND_DELIVERY_SRV;v=0002/A_OutbDeliveryHeader")
        self.assertEqual(len(rows), 2)
        self.assertIn("/API_OUTBOUND_DELIVERY_SRV;v=0002/A_OutbDeliveryHeader('0080000001')",
                      rows[0]["__metadata"]["uri"])
        self.assertEqual(rows[0]["HeaderGrossWeight"], "120.500")
        self.assertEqual(len(self.results(ROOT + "API_OUTBOUND_DELIVERY_SRV/A_OutbDeliveryHeader")), 2)

    def test_metadata_v2(self):
        reply = self.client.get(SO + "$metadata", headers=AUTH)
        self.assertEqual(reply.status, 200)
        self.assertTrue(reply.header("Content-Type").startswith("application/xml"))
        root = ET.fromstring(reply.body)
        self.assertEqual(root.get("Version"), "1.0")
        services = root.find("edmx:DataServices", NS)
        self.assertEqual(services.get(f"{{{NS['m']}}}DataServiceVersion"), "2.0")
        schema = services.find("edm:Schema", NS)
        self.assertEqual(schema.get("Namespace"), "API_SALES_ORDER_SRV")
        order = schema.find("edm:EntityType[@Name='A_SalesOrderType']", NS)
        self.assertEqual([k.get("Name") for k in order.findall("edm:Key/edm:PropertyRef", NS)], ["SalesOrder"])
        props = {p.get("Name"): p for p in order.findall("edm:Property", NS)}
        self.assertEqual(props["SalesOrder"].get("MaxLength"), "10")
        self.assertEqual(props["SalesOrder"].get("Nullable"), "false")
        self.assertEqual(props["CreationDate"].get("Type"), "Edm.DateTime")
        self.assertEqual(props["CreationDate"].get(f"{{{NS['sap']}}}display-format"), "Date")
        self.assertEqual(props["TotalNetAmount"].get("Precision"), "16")
        self.assertEqual(props["TotalNetAmount"].get("Scale"), "3")
        self.assertEqual(props["TotalNetAmount"].get(f"{{{NS['sap']}}}unit"), "TransactionCurrency")
        item = schema.find("edm:EntityType[@Name='A_SalesOrderItemType']", NS)
        self.assertEqual([k.get("Name") for k in item.findall("edm:Key/edm:PropertyRef", NS)],
                         ["SalesOrder", "SalesOrderItem"])
        container = schema.find("edm:EntityContainer", NS)
        self.assertEqual(container.get(f"{{{NS['m']}}}IsDefaultEntityContainer"), "true")
        sets = {s.get("Name"): s.get("EntityType") for s in container.findall("edm:EntitySet", NS)}
        self.assertEqual(sets["A_SalesOrder"], "API_SALES_ORDER_SRV.A_SalesOrderType")

    def test_unknown_service(self):
        error = self.error(ROOT + "API_NOPE_SRV/", 403)
        self.assertEqual(error["code"], "/IWFND/MED/170")
        self.assertEqual(error["message"]["value"],
                         "No service found for namespace '', name 'API_NOPE_SRV', version '0001'")
        self.assertEqual(error["innererror"]["application"]["service_id"], "API_NOPE_SRV")

    def test_unknown_entity_set(self):
        error = self.error(SO + "A_Nope", 404)
        self.assertEqual(error["code"], "005056A509B11EE1B9A8FEC11C21D78E")
        self.assertEqual(error["message"], {"lang": "en", "value": "Resource not found for the segment 'A_Nope'."})
        self.assertNotIn("application", error["innererror"])
        self.assertIn("transactionid", error["innererror"])

    def test_sap_headers(self):
        self.assertEqual(self.client.get(SO + "?$format=json", headers=AUTH).header("sap-server"), "true")
        reply = self.client.get(SO)
        self.assertEqual(reply.header("sap-server"), "true")
        self.assertEqual(reply.header("set-cookie"), "sap-usercontext=sap-client=100; path=/")
        self.assertEqual(reply.header("sap-system"), "S4H")

    def test_error_is_xml_without_json(self):
        reply = self.client.get(SO + "A_Nope", headers=AUTH)
        self.assertEqual(reply.status, 404)
        root = ET.fromstring(reply.body)
        self.assertEqual(root.tag, f"{{{NS['m']}}}error")


class WireFormatTest(SapTest):
    def test_entry_metadata_and_types(self):
        first = self.results(SO + "A_SalesOrder?$top=1")[0]
        uri = first["__metadata"]["uri"]
        self.assertTrue(uri.endswith("/sap/opu/odata/sap/API_SALES_ORDER_SRV/A_SalesOrder('0000004711')"))
        self.assertEqual(first["__metadata"]["id"], uri)
        self.assertEqual(first["__metadata"]["type"], "API_SALES_ORDER_SRV.A_SalesOrderType")
        self.assertEqual(first["CreationDate"], "/Date(1768435200000)/")
        self.assertEqual(first["LastChangeDateTime"], "/Date(1768473000000+0000)/")
        self.assertEqual(first["TotalNetAmount"], "1250000.000")
        self.assertEqual(first["SalesOrder"], "0000004711")

    def test_null_values(self):
        entry = self.get_json(SO + "A_SalesOrder('0000004713')")["d"]
        self.assertIsNone(entry["RequestedDeliveryDate"])

    def test_time_guid_boolean(self):
        rows = self.results(ROOT + "API_BUSINESS_PARTNER/A_BusinessPartner")
        self.assertEqual(rows[0]["CreationTime"], "PT09H30M00S")
        self.assertEqual(rows[0]["BusinessPartnerUUID"], "6e0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b")
        self.assertIs(rows[1]["BusinessPartnerIsBlocked"], True)
        self.assertEqual(rows[1]["CreationTime"], "PT14H05M00S")

    def test_other_edm_types(self):
        service = sap.Service.__new__(sap.Service)
        service.name, service.version, service.namespace = "S", 2, "S"
        cases = {
            "Edm.Int64": (12345678901, "12345678901"),
            "Edm.Int32": (7, 7),
            "Edm.Byte": (5, 5),
            "Edm.Double": (1.5, "1.5"),
        }
        for edm_type, (canonical, wire) in cases.items():
            prop = sap.Property("P", {"type": edm_type}, 0, 2, False)
            self.assertEqual(prop.v2_json(prop.parse(canonical)), wire, edm_type)

    def test_select_keeps_metadata_order(self):
        first = self.results(SO + "A_SalesOrder?$top=1&$select=TotalNetAmount,SalesOrder")[0]
        self.assertEqual(list(first), ["__metadata", "SalesOrder", "TotalNetAmount"])

    def test_select_unknown_property(self):
        error = self.error(SO + "A_SalesOrder?$select=Nope", 400)
        self.assertIn("Nope", error["message"]["value"])

    def test_inline_count_is_a_string(self):
        body = self.get_json(SO + "A_SalesOrder?$inlinecount=allpages&$top=1")
        self.assertEqual(body["d"]["__count"], "5")

    def test_composite_key_entry(self):
        entry = self.get_json(SO + "A_SalesOrderItem(SalesOrder='0000004711',SalesOrderItem='20')")["d"]
        self.assertEqual(entry["Material"], "TR-2000")
        self.assertEqual(entry["RequestedQuantity"], "2.500")
        self.assertTrue(entry["__metadata"]["uri"].endswith(
            "A_SalesOrderItem(SalesOrder='0000004711',SalesOrderItem='20')"))

    def test_dates_are_written_with_escaped_slashes(self):
        reply = self.client.get(SO + "A_SalesOrder('0000004711')?$format=json", headers=AUTH)
        self.assertIn('"CreationDate":"\\/Date(1768435200000)\\/"', reply.text)
        self.assertIn('"uri":"http://', reply.text)
        self.assertEqual(reply.json()["d"]["CreationDate"], "/Date(1768435200000)/")

    def test_paging_options_on_one_entity_are_rejected(self):
        error = self.error(SO + "A_SalesOrder('0000004711')?$top=1", 400)
        self.assertEqual(error["code"], "005056A509B11EE1B9A8FEC11C23378E")
        self.assertEqual(error["message"]["value"], "System query options '$orderby,$skip,$top,$skiptoken,"
                                                    "$inlinecount' are not allowed in the requested URI")

    def test_entry_not_found(self):
        self.error(SO + "A_SalesOrder('9999999999')", 404)

    def test_count_segment(self):
        reply = self.client.get(SO + "A_SalesOrder/$count?" + q("$filter=SalesOrganization eq '1010'"), headers=AUTH)
        self.assertEqual((reply.status, reply.text), (200, "3"))

    def test_property_value(self):
        body = self.get_json(SO + "A_SalesOrder('0000004712')/TotalNetAmount")
        self.assertEqual(body, {"d": {"TotalNetAmount": "830500.500"}})

    def test_atom_feed_without_json(self):
        reply = self.client.get(SO + "A_SalesOrder?$top=2&$inlinecount=allpages&$select=SalesOrder,CreationDate",
                                headers=AUTH)
        self.assertEqual(reply.status, 200)
        self.assertIn("application/atom+xml", reply.header("Content-Type"))
        feed = ET.fromstring(reply.body)
        self.assertEqual(feed.find("m:count", NS).text, "5")
        entries = feed.findall("atom:entry", NS)
        self.assertEqual(len(entries), 2)
        props = entries[0].find("atom:content/m:properties", NS)
        self.assertEqual(props.find("d:SalesOrder", NS).text, "0000004711")
        self.assertEqual(props.find("d:CreationDate", NS).text, "2026-01-15T00:00:00")


class FilterTest(SapTest):
    def orders(self, expression: str, extra: str = "") -> list[str]:
        rows = self.results(SO + "A_SalesOrder?$top=100&" + q("$filter=" + expression) + extra)
        return [r["SalesOrder"][-2:] for r in rows]

    def test_comparisons(self):
        self.assertEqual(self.orders("TransactionCurrency eq 'USD'"), ["13", "14"])
        self.assertEqual(self.orders("TransactionCurrency ne 'USD'"), ["11", "12", "15"])
        self.assertEqual(self.orders("TotalNetAmount gt 45000"), ["11", "12"])
        self.assertEqual(self.orders("TotalNetAmount ge 45000"), ["11", "12", "14"])
        self.assertEqual(self.orders("TotalNetAmount lt 1999.99"), ["15"])
        self.assertEqual(self.orders("TotalNetAmount le 1999.99M"), ["13", "15"])

    def test_logic_and_parentheses(self):
        self.assertEqual(self.orders("SalesOrganization eq '1020' and TransactionCurrency eq 'USD'"), ["13", "14"])
        self.assertEqual(self.orders("(OverallSDProcessStatus eq 'A' or OverallSDProcessStatus eq 'B') "
                                     "and SalesOrganization eq '1010'"), ["12", "15"])
        self.assertEqual(self.orders("not (SalesOrganization eq '1010')"), ["13", "14"])

    def test_datetime_literal(self):
        self.assertEqual(self.orders("CreationDate ge datetime'2026-02-01T00:00:00'"), ["12", "13", "15"])
        self.assertEqual(self.orders("CreationDate lt datetime'2026-01-01T00:00'"), ["14"])
        self.assertEqual(self.orders("LastChangeDateTime gt datetimeoffset'2026-02-10T16:00:00Z'"), ["13", "15"])

    def test_null_literal(self):
        self.assertEqual(self.orders("RequestedDeliveryDate eq null"), ["13"])

    def test_string_functions(self):
        self.assertEqual(self.orders("substringof('0001', SoldToParty)"), ["11", "13"])
        self.assertEqual(self.orders("substringof('0001', SoldToParty) eq true"), ["11", "13"])
        self.assertEqual(self.orders("startswith(SalesOrderType,'C')"), ["13"])
        self.assertEqual(self.orders("startswith(SalesOrderType,'c')"), [])
        self.assertEqual(self.orders("substringof('cr', SalesOrderType)"), ["13"])

    def test_case_functions_are_not_supported(self):
        error = self.error(SO + "A_SalesOrder?" + q("$filter=toupper(SalesOrderType) eq 'CR'"), 400)
        self.assertEqual(error["code"], "/IWBEP/CM_MGW_EXPR/000")
        self.assertEqual(error["message"]["value"], "Function toupper is not supported")
        self.assertEqual(self.orders("SalesOrderType eq 'tolower(x)'"), [])

    def test_quote_escaping(self):
        rows = self.results(ROOT + "API_BUSINESS_PARTNER/A_BusinessPartner?" +
                            q("$filter=BusinessPartnerFullName eq 'Ana Rojas' or BusinessPartnerFullName eq 'O''Hara'"))
        self.assertEqual(len(rows), 1)

    def test_boolean_and_guid(self):
        rows = self.results(ROOT + "API_BUSINESS_PARTNER/A_BusinessPartner?" +
                            q("$filter=BusinessPartnerIsBlocked eq true"))
        self.assertEqual([r["BusinessPartner"] for r in rows], ["0010100002"])
        rows = self.results(ROOT + "API_BUSINESS_PARTNER/A_BusinessPartner?" +
                            q("$filter=BusinessPartnerUUID eq guid'7A1B2C3D-4E5F-4A6B-9C7D-8E9F0A1B2C3D'"))
        self.assertEqual([r["BusinessPartner"] for r in rows], ["0010100002"])

    def test_orderby(self):
        rows = self.results(SO + "A_SalesOrder?$top=10&" + q("$orderby=TransactionCurrency desc,TotalNetAmount asc"))
        self.assertEqual([r["SalesOrder"][-2:] for r in rows], ["13", "14", "15", "12", "11"])

    def test_orderby_puts_nulls_first_ascending(self):
        rows = self.results(SO + "A_SalesOrder?$top=10&" + q("$orderby=RequestedDeliveryDate"))
        self.assertEqual(rows[0]["SalesOrder"], "0000004713")

    def test_top_and_skip(self):
        rows = self.results(SO + "A_SalesOrder?$top=2&$skip=1")
        self.assertEqual([r["SalesOrder"][-2:] for r in rows], ["12", "13"])

    def test_errors(self):
        for expression in ("SalesOrder eq", "SalesOrder eq 4711", "CreationDate ge '2026-01-01'",
                           "Nope eq 'x'", "contains(SalesOrder,'4')", "SalesOrder eq 'x' and", "CreationDate ge 2026-01-01"):
            with self.subTest(expression=expression):
                error = self.error(SO + "A_SalesOrder?" + q("$filter=" + expression), 400)
                self.assertEqual(error["code"], "005056A509B11EE1BB8AF4A65EC3CA20")
                self.assertTrue(error["message"]["value"])
        error = self.error(SO + "A_SalesOrder?" + q("$filter=SalesOrder eq 4711"), 400)
        self.assertEqual(error["message"]["value"], "Invalid parametertype used at function 'eq' (Position: 12)")

    def test_unknown_system_option(self):
        self.error(SO + "A_SalesOrder?$foo=1", 400)

    def test_bad_top(self):
        self.error(SO + "A_SalesOrder?$top=-1", 400)


class PagingTest(SapTest):
    page_size = 2

    def test_server_paging_follows_next_links(self):
        url = SO + "A_SalesOrder?$format=json&" + q("$filter=SalesOrganization ne 'X'")
        seen = []
        pages = 0
        while url:
            reply = self.client.get(url, headers=AUTH)
            self.assertEqual(reply.status, 200, reply.text)
            d = reply.json()["d"]
            self.assertLessEqual(len(d["results"]), 2)
            seen.extend(r["SalesOrder"] for r in d["results"])
            pages += 1
            nxt = d.get("__next")
            if nxt:
                self.assertTrue(nxt.startswith("http://"), nxt)
                self.assertIn("$skiptoken=", nxt)
                self.assertIn("$filter=", nxt)
                parts = urlsplit(nxt)
                url = parts.path + "?" + parts.query
            else:
                url = None
        self.assertEqual(pages, 3)
        self.assertEqual(len(seen), 5)
        self.assertEqual(len(set(seen)), 5)

    def test_next_link_drops_skip_and_counts_from_the_start(self):
        d = self.get_json(SO + "A_SalesOrder?$skip=1&$format=json&$inlinecount=allpages")["d"]
        self.assertEqual([r["SalesOrder"][-2:] for r in d["results"]], ["12", "13"])
        parts = urlsplit(d["__next"])
        self.assertEqual(parts.query, "$format=json&$inlinecount=allpages&$skiptoken=3")
        d = self.get_json(parts.path + "?" + parts.query)["d"]
        self.assertEqual([r["SalesOrder"][-2:] for r in d["results"]], ["14", "15"])
        self.assertEqual(d["__count"], "5")

    def test_top_within_page_size_has_no_next(self):
        d = self.get_json(SO + "A_SalesOrder?$top=2")["d"]
        self.assertNotIn("__next", d)

    def test_top_above_page_size_pages_up_to_top(self):
        d = self.get_json(SO + "A_SalesOrder?$top=3")["d"]
        self.assertEqual(len(d["results"]), 2)
        parts = urlsplit(d["__next"])
        self.assertEqual(parts.query, "$top=1&$skiptoken=2")
        d = self.get_json(parts.path + "?" + parts.query)["d"]
        self.assertEqual([r["SalesOrder"][-2:] for r in d["results"]], ["13"])
        self.assertNotIn("__next", d)


class V4Test(SapTest):
    V4 = ROOT + "CE_SALESORDER_0001/"
    page_size = 2

    def test_collection(self):
        body = self.get_json(self.V4 + "SalesOrder?$count=true&$select=SalesOrder,CreationDate,TotalNetAmount,"
                             "LastChangeDateTime")
        self.assertEqual(body["@odata.count"], 3)
        self.assertTrue(body["@odata.context"].startswith("$metadata#SalesOrder"))
        first = body["value"][0]
        self.assertEqual(first, {"SalesOrder": "0000004711", "CreationDate": "2026-01-15",
                                 "LastChangeDateTime": "2026-01-15T10:30:00Z", "TotalNetAmount": 1250000})
        self.assertEqual(body["value"][1]["TotalNetAmount"], 830500.5)
        self.assertIn("@odata.nextLink", body)

    def test_next_link(self):
        body = self.get_json(self.V4 + "SalesOrder")
        self.assertEqual(len(body["value"]), 2)
        link = body["@odata.nextLink"]
        self.assertTrue(link.startswith("SalesOrder?"), link)
        body = self.get_json(self.V4 + link)
        self.assertEqual([r["SalesOrder"] for r in body["value"]], ["0000004713"])
        self.assertNotIn("@odata.nextLink", body)

    def test_filter_v4_literals_and_functions(self):
        body = self.get_json(self.V4 + "SalesOrder?" + q("$filter=CreationDate ge 2026-02-01 and contains(SoldToParty,'0001')"))
        self.assertEqual([r["SalesOrder"] for r in body["value"]], ["0000004713"])
        body = self.get_json(self.V4 + "SalesOrder?" + q("$filter=SoldToParty in ('0010100002','0010100009')"))
        self.assertEqual([r["SalesOrder"] for r in body["value"]], ["0000004712"])

    def test_v4_error_format(self):
        body = self.get_json(self.V4 + "SalesOrder?" + q("$filter=substringof('1',SoldToParty)"), 400)
        self.assertIsInstance(body["error"]["message"], str)
        self.assertTrue(body["error"]["code"].startswith("/IWCOR/CX_OD_EXPR_PARSER_ERROR/"))
        body = self.get_json(self.V4 + "Nope", 404)
        self.assertEqual(body["error"]["code"], "/IWCOR/CX_OD_URI_NOT_MATCHING/005056A509B11EE38DCB75E2A43B5206")
        self.assertEqual(body["error"]["message"], "Resource not found for segment 'Nope'")

    def test_ieee754_compatible(self):
        reply = self.client.get(self.V4 + "SalesOrder?$count=true&$top=1",
                                headers=dict(AUTH, Accept="application/json;IEEE754Compatible=true"))
        body = reply.json()
        self.assertEqual(body["@odata.count"], "3")
        self.assertEqual(body["value"][0]["TotalNetAmount"], "1250000.000")
        self.assertIn("IEEE754Compatible=true", reply.header("Content-Type"))

    def test_metadata_v4(self):
        reply = self.client.get(self.V4 + "$metadata", headers=AUTH)
        root = ET.fromstring(reply.body)
        self.assertEqual(root.get("Version"), "4.0")
        ns = {"edm": "http://docs.oasis-open.org/odata/ns/edm", "edmx": "http://docs.oasis-open.org/odata/ns/edmx"}
        props = {p.get("Name"): p.get("Type") for p in root.iter("{http://docs.oasis-open.org/odata/ns/edm}Property")}
        self.assertEqual(props["CreationDate"], "Edm.Date")
        self.assertEqual(props["LastChangeDateTime"], "Edm.DateTimeOffset")
        self.assertIsNotNone(root.find("edmx:DataServices/edm:Schema/edm:EntityContainer", ns))


class CatalogTest(SapTest):
    def test_service_collection(self):
        body = self.get_json("/sap/opu/odata/IWFND/CATALOGSERVICE;v=2/ServiceCollection")
        names = [r["TechnicalServiceName"] for r in body["d"]["results"]]
        self.assertIn("API_SALES_ORDER_SRV", names)


class LargeDatasetTest(unittest.TestCase):
    def test_page_of_100k_rows_answers_fast(self):
        folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder)
        (folder / "schema.json").write_text(
            '{"services": {"Z_BIG_SRV": {"version": 2, "entitySets": {"Rows": {"keys": ["Id"], "properties": {'
            '"Id": {"type": "Edm.String"}, "Plant": {"type": "Edm.String"}, '
            '"Posted": {"type": "Edm.DateTime", "displayFormat": "Date"}, '
            '"Amount": {"type": "Edm.Decimal", "precision": 15, "scale": 2}}}}}}}')
        write_jsonl(folder / "Z_BIG_SRV__Rows.jsonl", (
            {"Id": f"{i:08d}", "Plant": f"P{i % 7}", "Posted": f"2026-{i % 12 + 1:02d}-{i % 28 + 1:02d}",
             "Amount": i % 1000 + 0.5} for i in range(100_000)))
        app = sap.SapApp(folder)
        app.quiet = True
        server = common.Server(app).start_background()
        self.addCleanup(server.stop)
        client = Client(server)
        started = time.perf_counter()
        reply = client.get(ROOT + "Z_BIG_SRV/Rows?$format=json&$top=1000&$skip=50000&$inlinecount=allpages&" +
                           q("$filter=Plant eq 'P3' and Amount gt 100&$orderby=Posted desc"), headers=AUTH)
        elapsed = time.perf_counter() - started
        self.assertEqual(reply.status, 200)
        self.assertEqual(len(reply.json()["d"]["results"]), 0)
        reply = client.get(ROOT + "Z_BIG_SRV/Rows?$format=json&$inlinecount=allpages&" +
                           q("$filter=Plant eq 'P3' and Amount gt 100&$orderby=Posted desc"), headers=AUTH)
        d = reply.json()["d"]
        self.assertEqual(len(d["results"]), 5000)
        self.assertGreater(int(d["__count"]), 5000)
        self.assertLess(elapsed, 1.0)


if __name__ == "__main__":
    unittest.main()
