import time
import unittest

from eval.harness.client import RUNS, ApiProblem, ApiTransportError, Client
from eval.tests.api_stub import ApiStub

KEY = "idempotency-key-0001"
BODY = {"topic": "What is the toll?", "harness": {"type": "massively_parallel"}}


class ClientTests(unittest.TestCase):
    def setUp(self):
        # A long delay keeps each run active, so that the reads are stable in a test.
        self.stub = ApiStub(usage=False, delay=3600)
        self.addCleanup(self.stub.close)
        self.client = Client(self.stub.origin)

    def paths(self):
        return [(method, path) for method, path, _, _ in self.stub.requests]

    def test_the_origin_has_no_trailing_slash_and_the_sends_carry_the_accept_header(self):
        client = Client(self.stub.origin + "/", attempts=1)
        self.assertEqual(client.origin, self.stub.origin)
        status, headers, body = client.request("GET", "/v1/capabilities")
        self.assertEqual((status, body["sotaAvailable"]), (200, True))
        self.assertEqual(self.stub.requests[0][2]["Accept"], "application/json")

    def test_the_key_of_the_api_goes_in_the_header_authorization(self):
        self.stub.key = "secret-key"
        self.assertEqual(Client(self.stub.origin, api_key="secret-key").capabilities()["writerModes"], ["default", "sota"])
        with self.assertRaises(ApiProblem) as caught:
            self.client.capabilities()
        self.assertEqual((caught.exception.status, caught.exception.code, caught.exception.title), (401, "unauthorized", "Unauthorized"))

    def test_a_problem_of_rfc_9457_raises_with_its_members(self):
        with self.assertRaises(ApiProblem) as caught:
            self.client.create_run({**BODY, "topic": "reject"}, KEY)
        problem = caught.exception
        # The commands print the problem as this text.
        self.assertEqual(str(problem), "HTTP 400 https://durable-researcher.local/problems/bad_request: topic must have at most 4000 code points.")
        self.assertEqual((problem.status, problem.code, problem.detail), (400, "bad_request", "topic must have at most 4000 code points."))
        self.assertEqual((problem.type, problem.instance, problem.minimum), ("https://durable-researcher.local/problems/bad_request", RUNS, None))
        self.assertEqual(problem.issues, [{"path": "topic", "reason": "too_big", "message": "too long"}])
        with self.assertRaises(ApiProblem) as caught:
            self.client.create_run({**BODY, "topic": "bad-limit"}, KEY)
        self.assertEqual((caught.exception.path, caught.exception.minimum), ("harness.maxCostUsd", 0.05))

    def test_a_create_sends_the_key_in_its_header_and_a_replay_gives_the_run_of_the_first_delivery(self):
        headers = {"Content-Type": "application/json", "Idempotency-Key": KEY}
        first = self.client.create_run(BODY, KEY)
        second = self.client.create_run(BODY, KEY)
        self.assertEqual((first["id"], second["id"]), ("run_0001", "run_0001"))
        self.assertEqual([(h["Content-Type"], h["Idempotency-Key"]) for _, path, h, _ in self.stub.requests if path == RUNS], [(headers["Content-Type"], KEY)] * 2)
        self.assertEqual(self.stub.creates(), [BODY, BODY])

    def test_a_key_that_came_with_another_body_gives_a_conflict(self):
        self.client.create_run(BODY, KEY)
        with self.assertRaises(ApiProblem) as caught:
            self.client.create_run({**BODY, "topic": "Another question"}, KEY)
        self.assertEqual((caught.exception.status, caught.exception.code), (409, "conflict"))

    def test_a_request_that_gets_no_answer_is_repeated_and_then_raises_a_transport_error(self):
        waits = []
        client = Client(self.stub.origin, attempts=2, retry_wait=0.25, sleep=waits.append)
        with self.assertRaises(ApiTransportError) as caught:
            client.create_run({**BODY, "topic": "drop"}, KEY)
        self.assertIn("in 2 attempts", str(caught.exception))
        self.assertEqual(waits, [0.25])
        # The reads and the cancel can repeat. A read that gets no answer is not a verdict on the run.
        self.assertEqual([path for method, path, _, _ in self.stub.requests], [RUNS, RUNS])
        # A client with no option makes three attempts, and it waits longer before each new attempt.
        waits.clear()
        client = Client(self.stub.origin, sleep=waits.append)
        with self.assertRaises(ApiTransportError) as caught:
            client.create_run({**BODY, "topic": "drop"}, KEY)
        self.assertIn("in 3 attempts", str(caught.exception))
        self.assertEqual(waits, [0.5, 1.0])
        # A client makes one attempt at least.
        self.stub.requests.clear()
        self.assertEqual(Client(self.stub.origin, attempts=0).capabilities()["writerModes"], ["default", "sota"])
        self.assertEqual(len(self.stub.requests), 1)

    def test_a_request_that_gets_no_answer_in_the_limit_of_time_is_a_transport_error(self):
        began = time.monotonic()
        with self.assertRaises(ApiTransportError) as caught:
            Client(self.stub.origin, timeout=0.2, attempts=1).request("GET", "/v1/slow-answer")
        self.assertIn("GET /v1/slow-answer got no answer from", str(caught.exception))
        self.assertLess(time.monotonic() - began, 1.5)

    def test_an_answer_that_is_not_a_problem_document_is_a_transport_error(self):
        with self.assertRaises(ApiTransportError) as caught:
            Client(self.stub.origin, attempts=1).request("GET", "/v1/not-json")
        self.assertIn("without a problem document", str(caught.exception))

    def test_the_identifier_of_a_run_is_quoted_in_the_path(self):
        self.assertEqual(Client._path("a/b c"), f"{RUNS}/a%2Fb%20c")

    def test_each_read_of_the_contract_has_its_path_and_its_shape(self):
        run = self.client.create_run(BODY, KEY)
        run_id = run["id"]
        self.assertEqual(self.client.get_run(run_id)["id"], run_id)
        events = self.client.list_events(run_id, after=0, limit=10)
        self.assertEqual([event["type"] for event in events], ["run.started"])
        # Without an option, the events start at the first one, and a page has 100 events.
        self.assertEqual(self.client.list_events(run_id), events)
        report = self.client.get_report(run_id)
        self.assertEqual((report["id"], report["status"], report["report"]), (run_id, "queued", None))
        self.assertEqual([item["id"] for item in self.client.list_runs()], [run_id])
        cancelled = self.client.cancel_run(run_id)
        self.assertEqual((cancelled["status"], cancelled["stopReason"]), ("cancelled", "user_finalize"))
        self.assertEqual(self.client.cancel_run(run_id)["status"], "cancelled")
        self.assertEqual(self.client.get_report(run_id)["report"], None)
        self.assertEqual(
            self.paths()[1:],
            [("GET", f"{RUNS}/{run_id}"), ("GET", f"{RUNS}/{run_id}/events?after=0&limit=10"), ("GET", f"{RUNS}/{run_id}/events?after=0&limit=100"), ("GET", f"{RUNS}/{run_id}/report"), ("GET", f"{RUNS}?limit=100")] + [("POST", f"{RUNS}/{run_id}/actions/cancel")] * 2 + [("GET", f"{RUNS}/{run_id}/report")],
        )

    def test_the_published_document_and_the_capabilities_have_their_paths(self):
        document = self.client.openapi()
        self.assertEqual((document["info"]["version"], len(document["paths"])), ("stub-1", 0))
        self.assertEqual(self.client.capabilities()["limits"]["fast"]["maxCostUsd"], 0.35)
        self.assertEqual(self.paths()[-2:], [("GET", "/v1/openapi.json"), ("GET", "/v1/capabilities")])

    def test_an_unknown_run_gives_not_found(self):
        with self.assertRaises(ApiProblem) as caught:
            self.client.get_run("gone")
        self.assertEqual((caught.exception.status, caught.exception.code), (404, "not_found"))
