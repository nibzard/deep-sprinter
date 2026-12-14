"""A stand-in for the `/v1` API in the tests of the HTTP benchmark runner.

It is a server of the standard library on a free port of the loopback interface. Its answers have the shape of
`src/api/openapi.json`. The prompt of a task selects the behavior:

- Each other prompt: the run ends after `delay` seconds with a report.
- `slow`: the run stays active until a client cancels it.
- `fail`: the run ends with the status `failed`, and it has no report.
- `reject`: the create request gives `400 bad_request` at `topic`.
- `unavailable`: the create request gives `400 harness_unavailable`.
- `drop`: the API closes the connection of the create request without an answer.
- `create-error`: the API makes the run, then the create request gives `500 internal_error`. The service commits the
  run before it builds the answer, so the run of that key exists.
- `overloaded`: the API makes the run, then the create request gives `503 service_unavailable`.
- A read of `/v1/slow-answer`: the API answers after two seconds.
- `report-error`: the run ends with a report, but the request of the report gives `500 internal_error`.
- A prompt in `drop_reads`: the API closes the connection of each request that reads the run or cancels it.
- A prompt that is a key of `fail_reads`: the first reads of its run give `500 internal_error`, as many as the
  number states.
- `stubborn`: the run stays active, and a cancel does not end it.
- A prompt in `refuse_cancel`: the cancel gives `409 conflict`.
- `no-id`: the answer of the create request states no identifier of the run.
- `number-id`: the identifier of the run in each answer is a number.
- `vanish`: each request that reads the run, or cancels it, gives `404 not_found`.

`findings` is the number of findings that a run makes before its report.

The server records each request, and each cancel with the time of its arrival.
"""

from datetime import datetime, timedelta, timezone
import copy
import http.server
import json
from pathlib import Path
import re
import threading
import time
import urllib.parse

RUNS = "/v1/research-runs"
PROBLEM_TYPE = "https://durable-researcher.local/problems"
TERMINAL = ("completed", "partial", "failed", "cancelled")
FAST = {"maxCostUsd": 0.35, "maxWallClockMs": 60000, "evidenceDeadlineMs": 15000}
DEEP = {"maxCostUsd": 1.5, "maxWallClockMs": 120000, "evidenceDeadlineMs": 20000}
LIMITS = {"fast": FAST, "deep": DEEP}
""" The prompts of which the create request makes the run, then gives a problem of 500 or above: `(code, status, detail)`. """
CREATE_PROBLEMS = {
    "create-error": ("internal_error", 500, "Unexpected error"),
    "overloaded": ("service_unavailable", 503, "The API is overloaded."),
}


def problem(code: str, status: int, detail: str, instance: str, **members) -> dict:
    return {
        "type": f"{PROBLEM_TYPE}/{code}",
        "title": code.replace("_", " ").capitalize(),
        "status": status,
        "detail": detail,
        "instance": instance,
        **members,
    }


class ApiStub:
    """
    The stand-in. `key` is the key of the API, or `None` for an open API. With `usage`, each run that ended states
    its charge. `spend` maps a prompt to `(known, pending)`, or to `(known, pending, uncertain)` for its run. `watch`
    is a file: each cancel records whether that file exists at that moment.
    """

    def __init__(self, *, key=None, usage=True, delay=0.05, sota=True, enforced_cost=None, limits=None, spend=None, watch=None, drop_reads=(), fail_reads=None, refuse_cancel=(), findings=1, writer_label="stub-writer"):
        self.key = key
        self.usage = usage
        self.delay = delay
        self.findings = findings
        self.sota = sota
        # The model that writes the reports in the mode `default`, as `/v1/capabilities` names it.
        self.writer_label = writer_label
        self.enforced_cost = enforced_cost
        self.limits = limits or LIMITS
        self.spend = spend or {}
        self.watch = watch
        self.drop_reads = frozenset(drop_reads)
        self.fail_reads = dict(fail_reads or {})
        self.refuse_cancel = frozenset(refuse_cancel)
        self._fails: dict[str, int] = {}
        self.requests: list[tuple[str, str, dict, object]] = []
        self.cancels: list[dict] = []
        self._runs: dict[str, dict] = {}
        self._events: dict[str, list[dict]] = {}
        self._keys: dict[str, tuple[str, str]] = {}
        self._serial = 0
        self._lock = threading.Lock()
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.server.stub = self
        self.server.daemon_threads = True
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self._thread.start()

    def __enter__(self):
        return self

    def __exit__(self, *exception):
        self.close()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self._thread.join(10)

    def creates(self) -> list[dict]:
        """ The body of each create request, in their order of arrival. """
        with self._lock:
            return [body for method, path, _, body in self.requests if method == "POST" and path == RUNS]

    def keys(self) -> list[str]:
        with self._lock:
            return [headers.get("Idempotency-Key") for method, path, headers, _ in self.requests if method == "POST" and path == RUNS]

    def run(self, run_id: str) -> dict | None:
        """ The last snapshot of a run, or `None` for an unknown run. The snapshot is a copy. """
        with self._lock:
            return copy.deepcopy(self._runs.get(run_id))

    def handle(self, method: str, path: str, headers: dict, body: bytes):
        """ Answers one request with `(status, payload)`, or with `None` to close the connection. """
        parsed = urllib.parse.urlsplit(path)
        with self._lock:
            # The path keeps its query string, so that a test can check the parameters of a read.
            self.requests.append((method, path, dict(headers), json.loads(body) if body else None))
            return self._handle(method, parsed, headers, body)

    def _handle(self, method: str, parsed, headers: dict, body: bytes):
        path = parsed.path
        if self.key is not None and headers.get("Authorization") != f"Bearer {self.key}":
            return 401, problem("unauthorized", 401, "The API needs a key in the header Authorization.", path)
        if path == "/v1/openapi.json":
            return 200, {"openapi": "3.1.0", "info": {"title": "Stub", "version": "stub-1"}, "paths": {}}
        if path == "/v1/capabilities":
            return 200, self._capabilities()
        if path == "/v1/not-json":
            return 500, "The API is not well."
        if path == "/v1/slow-answer":
            time.sleep(2)
            return 200, {"slow": True}
        if path == RUNS and method == "GET":
            return 200, {"data": [self._snapshot(run_id) for run_id in self._runs], "nextCursor": None}
        if path == RUNS:
            return self._create(method, headers, body, path)
        match = re.fullmatch(rf"{RUNS}/([^/]+)(/report|/events|/actions/cancel)?", path)
        if match is None:
            return 404, problem("not_found", 404, f"The API has no path {path}.", path)
        run_id, action = urllib.parse.unquote(match[1]), match[2]
        if run_id not in self._runs or self._runs[run_id]["topic"] == "vanish":
            return 404, problem("not_found", 404, f"The API has no run {run_id}.", path)
        if self._runs[run_id]["topic"] in self.drop_reads and action in (None, "/actions/cancel"):
            # No answer: the connection ends.
            return None
        if action is None and method == "GET" and self._fails.get(run_id, 0) > 0:
            self._fails[run_id] -= 1
            return 500, problem("internal_error", 500, "The API is not ready.", path)
        if action == "/actions/cancel" and method == "POST":
            if self._runs[run_id]["topic"] in self.refuse_cancel:
                return 409, problem("conflict", 409, "The run cannot stop now.", path)
            return 200, self._cancel(run_id)
        if action == "/report" and method == "GET":
            return self._report(run_id, path)
        if action == "/events" and method == "GET":
            query = urllib.parse.parse_qs(parsed.query)
            after, limit = int(query.get("after", ["0"])[0]), int(query.get("limit", ["100"])[0])
            events = [event for event in self._events[run_id] if event["id"] > after][:limit]
            return 200, {"data": events, "nextCursor": None}
        if action is None and method == "GET":
            return 200, self._snapshot(run_id)
        return 405, problem("method_not_allowed", 405, "The method is not allowed here.", path)

    def _capabilities(self) -> dict:
        return {
            "defaultWriterLabel": self.writer_label,
            "writerModes": ["default", "sota"] if self.sota else ["default"],
            "sotaAvailable": self.sota,
            "limits": self.limits,
        }

    def _create(self, method: str, headers: dict, body: bytes, path: str):
        if method != "POST":
            return 405, problem("method_not_allowed", 405, "The method is not allowed here.", path)
        if headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
            return 415, problem("unsupported_media_type", 415, "Send application/json.", path)
        key = headers.get("Idempotency-Key")
        if key is None or not 8 <= len(key) <= 255:
            return 400, problem("bad_request", 400, "The header Idempotency-Key must have 8 to 255 characters.", path)
        try:
            request = json.loads(body)
        except ValueError:
            return 400, problem("bad_request", 400, "The body is not JSON.", path)
        topic = request.get("topic") if isinstance(request, dict) else None
        if topic == "drop":
            # No answer: the connection ends.
            return None
        if topic == "reject":
            return 400, problem("bad_request", 400, "topic must have at most 4000 code points.", path, issues=[{"path": "topic", "reason": "too_big", "message": "too long"}])
        if topic == "unavailable":
            return 400, problem("harness_unavailable", 400, "This deployment cannot run the harness.", path, harness="massively_parallel", supportedHarnesses=["massively_parallel"])
        if topic == "bad-limit":
            return 400, problem("bad_request", 400, "harness.maxCostUsd is below the minimum.", path, path="harness.maxCostUsd", minimum=0.05)
        stored = self._keys.get(key)
        if stored is not None:
            if stored[1] == body.decode("utf-8"):
                return 202, self._snapshot(stored[0])
            return 409, problem("conflict", 409, "The key was used with another body.", path)
        self._serial += 1
        run_id = f"run_{self._serial:04d}"
        now = time.monotonic()
        harness = request.get("harness") or {}
        limits = {
            "maxBranches": harness.get("maxBranches", 16),
            "maxSearchRequests": harness.get("maxSearchRequests", 24),
            "researchDeadlineMs": harness.get("researchDeadlineMs", 15000),
            "maxCostUsd": self.enforced_cost if self.enforced_cost is not None else harness.get("maxCostUsd", 0.35),
            "maxWallClockMs": harness.get("maxWallClockMs", 60000),
        }
        self._runs[run_id] = {
            "id": run_id,
            "topic": topic,
            "params": {"topic": topic, "depth": request.get("depth", "quick"), "optimizeFor": request.get("optimizeFor", "balanced"), "harness": harness},
            "limits": limits,
            "created": now,
            "created_at": datetime.now(timezone.utc),
            "status": "queued",
            "phase": None,
            "stop_reason": None,
        }
        self._events[run_id] = [{"id": 1, "runId": run_id, "type": "run.started", "payload": {"startedAt": self._time(run_id, 0)}, "createdAt": self._time(run_id, 0)}]
        self._keys[key] = (run_id, body.decode("utf-8"))
        self._fails[run_id] = self.fail_reads.get(topic, 0)
        if topic in CREATE_PROBLEMS:
            code, status, detail = CREATE_PROBLEMS[topic]
            return status, problem(code, status, detail, path)
        return 202, self._snapshot(run_id)

    def _time(self, run_id: str, seconds: float) -> str:
        return (self._runs[run_id]["created_at"] + timedelta(seconds=seconds)).isoformat(timespec="milliseconds").replace("+00:00", "Z")

    def _advance(self, run: dict) -> None:
        """ Ends a run whose delay ended. A run with the prompt `slow` stays active until a cancel. """
        if run["status"] in TERMINAL or run["topic"] in ("slow", "stubborn"):
            return
        elapsed = time.monotonic() - run["created"]
        if run["status"] == "queued" and elapsed >= self.delay * 0.4:
            run["status"], run["phase"] = "running", "investigating"
            self._event(run, "run.phase", {"phase": "investigating"}, 0.4)
        if elapsed < self.delay:
            return
        if run["topic"] == "fail":
            run.update(status="failed", phase=None, stop_reason="low_expected_value")
            self._event(run, "run.terminal", {"status": "failed", "stopReason": "low_expected_value"}, 1)
            return
        # The findings come between the half and the six tenth of the delay. The first is at 0.5 of the delay when
        # the run makes more than one.
        for number in range(1, self.findings + 1):
            self._event(run, "finding.upserted", {"findingId": f"f{number}"}, 0.6 - 0.1 * (self.findings - number) / max(1, self.findings - 1))
        self._event(run, "report.completed", {"characters": 42}, 0.9)
        run.update(status="completed", phase=None, stop_reason="sufficient")
        self._event(run, "run.terminal", {"status": "completed", "stopReason": "sufficient"}, 1)

    def _event(self, run: dict, kind: str, payload: dict, fraction: float) -> None:
        events = self._events[run["id"]]
        events.append({"id": len(events) + 1, "runId": run["id"], "type": kind, "payload": payload, "createdAt": self._time(run["id"], self.delay * fraction)})

    def _cancel(self, run_id: str) -> dict:
        run = self._runs[run_id]
        if run["status"] not in TERMINAL and run["topic"] != "stubborn":
            run.update(status="cancelled", phase=None, stop_reason="user_finalize")
            self._event(run, "run.terminal", {"status": "cancelled", "stopReason": "user_finalize"}, 1)
        self.cancels.append(
            {"run_id": run_id, "at": time.time(), "watch_exists": Path(self.watch).exists() if self.watch else None}
        )
        return self._snapshot(run_id)

    def _snapshot(self, run_id: str) -> dict:
        run = self._runs[run_id]
        self._advance(run)
        events = self._events[run_id]
        found = sum(event["type"] == "finding.upserted" for event in events)
        snapshot = {
            "id": {"no-id": None, "number-id": 7}.get(run["topic"], run_id),
            "kind": "massively_parallel",
            "status": run["status"],
            "phase": run["phase"],
            "topic": run["topic"],
            "params": run["params"],
            "createdAt": self._time(run_id, 0),
            "updatedAt": self._time(run_id, self.delay if run["status"] in TERMINAL else 0),
            "stopReason": run["stop_reason"],
            "eventWatermark": events[-1]["id"],
            "findings": [{"id": f"f{number}"} for number in range(1, found + 1)],
            "stats": {"activeBranches": 0 if run["status"] in TERMINAL else 2, "sourcesExamined": 3 if run["status"] in TERMINAL else 0, "findings": found},
            "limits": run["limits"],
            "links": {"self": f"{RUNS}/{run_id}"},
        }
        if run["status"] in TERMINAL:
            snapshot.update(deadlineAt=self._time(run_id, 60), timings={"queued": 12, "researching": 900, "synthesizing": 300, "verifying": 20}, coverage={"requiredQuestions": 4, "covered": 3, "partial": 1, "missing": 0})
            if self.usage:
                charge = self.spend.get(run["topic"]) or {
                    "completed": (0.0125, 0.0005),
                    "failed": (0.004, 0.0),
                    "cancelled": (0.003, 0.002),
                }[run["status"]]
                known, pending = charge[:2]
                # A call that reached its provider and stated no charge has an uncertain charge.
                uncertain = charge[2] if len(charge) > 2 else 0.0
                snapshot["usage"] = {
                    "inputTokens": 1200,
                    "outputTokens": 340,
                    "cacheReadTokens": 0,
                    "estimatedCostUsd": known,
                    "reportedCostUsd": known * 0.8,
                    "uncertainCostUsd": uncertain,
                    "pendingReservationCostUsd": pending,
                    "sources": 3,
                    "models": {"stub-1": {"calls": 4}},
                }
        return snapshot

    def _report(self, run_id: str, path: str) -> dict:
        run = self._runs[run_id]
        self._advance(run)
        if run["topic"] == "report-error":
            return 500, problem("internal_error", 500, "Unexpected error", path)
        if run["topic"] == "fail" or run["status"] != "completed":
            return 200, {"id": run_id, "status": run["status"], "report": None, "verificationStatus": None, "links": {"self": f"{RUNS}/{run_id}"}}
        return 200, {
            "id": run_id,
            "status": run["status"],
            "report": f"# Report of {run['topic']}\n\nThe stub wrote this report.\n",
            "verificationStatus": "verified",
            "links": {"self": f"{RUNS}/{run_id}"},
        }


class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *arguments):
        pass

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def _dispatch(self, method: str) -> None:
        stub = self.server.stub
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        answer = stub.handle(method, self.path, self.headers, body)
        if answer is None:
            self.close_connection = True
            return
        status, payload = answer
        media = "text/plain" if isinstance(payload, str) else "application/json"
        if isinstance(payload, dict) and str(payload.get("type", "")).startswith(PROBLEM_TYPE):
            media = "application/problem+json"
        data = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", media)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except OSError:
            # The client ended its wait before the answer, as a read of `/v1/slow-answer` does.
            self.close_connection = True
