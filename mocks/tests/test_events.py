import json
import os
import re
import shutil
import tempfile
import time
import unittest
from pathlib import Path

from support import MOCKS, Client, ServerTest

from servers import common, events

AUTH = {"Authorization": "Bearer demo-m2m"}
INTAKE = "/api/v1/orgs/org-demo/integrations/events"
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
BINDINGS = [
    {"id": "b-all", "name": "Todos los abiertos", "eventType": "trama.hallazgo.abierto"},
    {"id": "b-scope", "name": "Solo cartera vencida", "eventType": "trama.hallazgo.abierto",
     "scopeKind": "control", "scopeKey": "cobranza/cartera-vencida"},
    {"id": "b-cond", "name": "Críticos de minería", "eventType": "trama.hallazgo.abierto",
     "matchCondition": {"severidad": "CRITICO", "cliente.rubro": "mineria", "urgente": True, "intentos": 3,
                        "revisado": None}},
    {"id": "b-off", "name": "Apagado", "eventType": "trama.hallazgo.abierto", "enabled": False},
    {"id": "b-org", "name": "Solo otra org", "eventType": "trama.hallazgo.abierto", "org": "otra-org"},
    {"id": "b-closed", "name": "Cierres", "eventType": "trama.hallazgo.cerrado"},
]


def event(event_key="cobranza/cartera-vencida/C-0042/2026-12-23T10:00:00Z/abierto", **overrides):
    body = {"eventType": "trama.hallazgo.abierto", "scopeKind": "control", "scopeKey": "cobranza/otro",
            "eventKey": event_key,
            "context": {"receta": "cobranza", "control": "cartera-vencida", "hallazgo": "C-0042",
                        "mensaje": "Factura vencida hace 45 días", "severidad": "aviso", "proyecto": "demo",
                        "abierto_en": "2026-12-23T10:00:00Z"}}
    body.update(overrides)
    return body


class EventsTest(ServerTest):
    @classmethod
    def make_app(cls):
        cls.folder = Path(tempfile.mkdtemp())
        cls.bindings_file = cls.folder / "bindings.json"
        cls.bindings_file.write_text(json.dumps({"bindings": BINDINGS}))
        return events.EventsApp(cls.folder / "estado", cls.bindings_file)

    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        shutil.rmtree(cls.folder)

    def setUp(self):
        self.assertEqual(self.client.request("DELETE", "/_events").status, 204)

    def send(self, body, headers=None, path=INTAKE):
        return self.client.post(path, body, dict(AUTH, **(headers or {})))

    def matched(self, body) -> list[str]:
        reply = self.send(body)
        self.assertIn(reply.status, (202, 204), reply.text)
        return [b["id"] for b in self.client.get("/_events").json()[-1]["bindings"]]


class IntakeTest(EventsTest):
    def test_rule1_event_type_is_required(self):
        for body in ({"scopeKind": "control"}, {"eventType": "   "}, {"eventType": None}):
            with self.subTest(body=body):
                reply = self.send(body)
                self.assertEqual(reply.status, 400)
                self.assertEqual(reply.json(), {"error": "eventType is required"})
        reply = self.client.post(INTAKE, b"", dict(AUTH, **{"Content-Type": "application/json"}))
        self.assertEqual((reply.status, reply.json()), (400, {"error": "eventType is required"}))
        self.assertEqual(self.client.get("/_events").json(), [])

    def test_rule2_scope(self):
        self.assertNotIn("b-scope", self.matched(event(scopeKey="cobranza/otro")))
        self.assertIn("b-scope", self.matched(event(scopeKey="cobranza/cartera-vencida", eventKey="k2")))
        self.assertNotIn("b-scope", self.matched(event(scopeKind="Control", scopeKey="cobranza/cartera-vencida",
                                                       eventKey="k3")))
        self.assertIn("b-all", self.matched(event(scopeKind=None, scopeKey=None, eventKey="k4")))

    def test_rule2_match_condition(self):
        context = {"severidad": "critico", "cliente": {"rubro": "Mineria"}, "urgente": "true", "intentos": "3"}
        self.assertIn("b-cond", self.matched(event(context=context, eventKey="c1")))
        cases = {
            "path missing": {"severidad": "critico", "urgente": True, "intentos": 3},
            "one entry differs": dict(context, intentos=4),
            "null expected but present": dict(context, revisado=False),
            "not an object on the path": dict(context, cliente="mineria"),
        }
        for number, (label, ctx) in enumerate(cases.items()):
            with self.subTest(label):
                self.assertNotIn("b-cond", self.matched(event(context=ctx, eventKey=f"c-miss-{number}")))
        self.assertIn("b-cond", self.matched(event(context=dict(context, revisado=None), eventKey="c2")))

    def test_rule2_enabled_org_and_type(self):
        ids = self.matched(event(eventType="  trama.hallazgo.abierto  "))
        self.assertEqual(ids, ["b-all"])
        other = self.send(event(eventKey="o1"), path="/api/v1/orgs/otra-org/integrations/events")
        self.assertEqual(other.status, 202)
        self.assertEqual([b["id"] for b in self.client.get("/_events").json()[-1]["bindings"]], ["b-all", "b-org"])
        self.assertEqual(self.send(event(eventType="trama.hallazgo.ignorado")).status, 204)

    def test_rule3_dedupe_key(self):
        self.send(event())
        first = self.client.get("/_events").json()[-1]["bindings"][0]
        self.assertEqual(first["dedupeKey"], "evt:b-all:cobranza/cartera-vencida/C-0042/2026-12-23T10:00:00Z/abierto")
        self.send(event(eventKey="  ", scopeKind="control", scopeKey="cobranza/x"))
        self.assertEqual(self.client.get("/_events").json()[-1]["bindings"][0]["dedupeKey"],
                         "evt:b-all:control:cobranza/x")
        self.send(event(eventKey=None, scopeKind=None, scopeKey=None))
        self.assertEqual(self.client.get("/_events").json()[-1]["bindings"][0]["dedupeKey"], "evt:b-all:null:null")
        self.send(event(eventKey="x" * 1000))
        self.assertEqual(len(self.client.get("/_events").json()[-1]["bindings"][0]["dedupeKey"]), 640)

    def test_rule3_and_rule4_repeated_key_creates_no_job(self):
        first = self.send(event())
        self.assertEqual(first.status, 202)
        self.assertEqual(first.header("Content-Type"), "application/json;charset=UTF-8")
        job_ids = first.json()["jobIds"]
        self.assertEqual(len(job_ids), 1)
        self.assertRegex(job_ids[0], UUID)
        again = self.send(event())
        self.assertEqual(again.status, 204)
        self.assertEqual(again.body, b"")
        self.assertIsNone(again.header("Content-Type"))
        critical = event(context=dict(event()["context"], severidad="critico", cliente={"rubro": "mineria"},
                                      urgente=True, intentos=3))
        partly = self.send(critical)
        self.assertEqual(partly.status, 202)
        self.assertEqual(len(partly.json()["jobIds"]), 1)

    def test_rule4_no_binding_is_204(self):
        reply = self.send(event(eventType="trama.otra.cosa"))
        self.assertEqual((reply.status, reply.body), (204, b""))

    def test_rule5_every_event_is_kept(self):
        self.send(event())
        self.send(event())
        self.send(event(eventType="trama.otra.cosa"))
        kept = self.client.get("/_events").json()
        self.assertEqual([e["status"] for e in kept], [202, 204, 204])
        self.assertEqual(kept[0]["bindings"][0]["name"], "Todos los abiertos")
        self.assertEqual([b["new"] for b in kept[0]["bindings"]], [True])
        self.assertEqual([b["new"] for b in kept[1]["bindings"]], [False])
        self.assertIsNone(kept[1]["bindings"][0]["jobId"])
        self.assertEqual(kept[0]["jobIds"], [kept[0]["bindings"][0]["jobId"]])
        self.assertEqual(kept[2]["bindings"], [])
        self.assertEqual(kept[0]["context"]["mensaje"], "Factura vencida hace 45 días")
        self.assertEqual(kept[0]["org"], "org-demo")
        self.assertRegex(kept[0]["receivedAt"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")

    def test_delete_resets_dedupe(self):
        self.assertEqual(self.send(event()).status, 202)
        self.client.request("DELETE", "/_events")
        self.assertEqual(self.client.get("/_events").json(), [])
        self.assertEqual(self.send(event()).status, 202)


class RequestErrorsTest(EventsTest):
    def test_authentication(self):
        for headers in ({}, {"Authorization": "Bearer nope"}, {"Authorization": "Basic ZGVtby1tMm06"}):
            with self.subTest(headers=headers):
                reply = self.client.post(INTAKE, event(), headers)
                self.assertEqual((reply.status, reply.body), (401, b""))
                self.assertEqual(reply.header("WWW-Authenticate"), "Bearer")
        self.assertEqual(self.client.post(INTAKE, event(), {"Authorization": "bearer demo-m2m"}).status, 202)

    def test_bad_bodies(self):
        self.assertEqual(self.send("eventType=x", {"Content-Type": "text/plain"}).status, 415)
        for body in ("{nope", "[1, 2]", json.dumps(event(context="texto")), json.dumps(event(eventType={"a": 1}))):
            with self.subTest(body=body):
                reply = self.send(body, {"Content-Type": "application/json"})
                self.assertEqual((reply.status, reply.body), (400, b""))
        self.assertEqual(self.client.get("/_events").json(), [])

    def test_scalars_become_text(self):
        self.assertEqual(self.send(event(eventKey=12345)).status, 202)
        self.assertEqual(self.client.get("/_events").json()[-1]["eventKey"], "12345")

    def test_routes(self):
        self.assertEqual(self.client.get(INTAKE, AUTH).status, 405)
        self.assertEqual(self.client.get("/api/v1/orgs/x/otra").status, 404)


class PageTest(EventsTest):
    def test_page(self):
        reply = self.client.get("/")
        self.assertEqual(reply.status, 200)
        self.assertEqual(reply.header("Content-Type"), "text/html; charset=utf-8")
        self.assertIn("<title>ModularIoT · eventos recibidos</title>", reply.text)
        self.assertNotRegex(reply.text, r"https?://|<link |src=")
        self.assertIn('fetch("/_events"', reply.text)


class PersistenceTest(unittest.TestCase):
    def test_events_survive_a_restart(self):
        folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder)
        bindings = folder / "bindings.json"
        bindings.write_text(json.dumps(BINDINGS))
        first = events.EventsApp(folder, bindings)
        first.quiet = True
        server = common.Server(first).start_background()
        self.assertEqual(Client(server).post(INTAKE, event(), AUTH).status, 202)
        server.stop()
        self.assertEqual(len((folder / "eventos.jsonl").read_text().splitlines()), 1)
        second = events.EventsApp(folder, bindings)
        second.quiet = True
        server = common.Server(second).start_background()
        self.addCleanup(server.stop)
        client = Client(server)
        self.assertEqual(len(client.get("/_events").json()), 1)
        self.assertEqual(client.post(INTAKE, event(), AUTH).status, 204)

    def test_bindings_reload_when_the_file_changes(self):
        folder = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder)
        bindings = folder / "bindings.json"
        bindings.write_text(json.dumps([]))
        app = events.EventsApp(None, bindings)
        app.quiet = True
        server = common.Server(app).start_background()
        self.addCleanup(server.stop)
        client = Client(server)
        self.assertEqual(client.post(INTAKE, event(), AUTH).status, 204)
        bindings.write_text(json.dumps(BINDINGS[:1]))
        os.utime(bindings, ns=(time.time_ns() + 10**9, time.time_ns() + 10**9))
        self.assertEqual(client.post(INTAKE, event(), AUTH).status, 202)


class ExampleBindingsTest(ServerTest):
    @classmethod
    def make_app(cls):
        return events.EventsApp(None, MOCKS / "servers" / "bindings.json")

    def test_shipped_bindings(self):
        client = self.client
        scope = {"scopeKind": "trama_control", "scopeKey": "sap-pedido-a-cobro/planta-bajo-meta-otif"}
        aviso = event("sap-pedido-a-cobro/planta-bajo-meta-otif/1200|2026-T4/2026-12-23T10:00:00Z/abierto", **scope,
                      context={"receta": "sap-pedido-a-cobro", "control": "planta-bajo-meta-otif", "severidad": "aviso"})
        self.assertEqual(len(client.post(INTAKE, aviso, AUTH).json()["jobIds"]), 1)
        critico = event("mercado-automotor-anac/marca-propia-pierde/SUV|ORVIK/2026-12-23T10:05:00Z/abierto",
                        scopeKind="trama_control", scopeKey="mercado-automotor-anac/marca-propia-pierde",
                        context={"receta": "mercado-automotor-anac", "control": "marca-propia-pierde", "severidad": "critico"})
        self.assertEqual(len(client.post(INTAKE, critico, AUTH).json()["jobIds"]), 2)
        cerrado = event("sap-pedido-a-cobro/planta-bajo-meta-otif/1200|2026-T4/2026-12-23T10:00:00Z/cerrado",
                        eventType="trama.hallazgo.cerrado", **scope)
        self.assertEqual(client.post(INTAKE, cerrado, AUTH).status, 204)
        names = [[b["name"] for b in e["bindings"]] for e in client.get("/_events").json()]
        self.assertEqual(names, [["Correo a logística"], ["Correo a gerencia de marcas", "Caso en Torre de Control"], []])


if __name__ == "__main__":
    unittest.main()
