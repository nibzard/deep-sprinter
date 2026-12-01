"""The client of the `/v1` API for the HTTP benchmark runner.

The contract is `src/api/openapi.json` (spec.md §8.3). The client uses the standard library only. It sends the key of
the deployment in the header `Authorization: Bearer`, and it reads the problems of RFC 9457 that the API gives.

A request that can repeat without a second effect repeats after a failure of the transport: a read, a create with
the same idempotency key, and a cancel. The API answers a repeated create with the run of its first delivery.
"""

import http.client
import json
import urllib.error
import time
import urllib.parse
import urllib.request

RUNS = "/v1/research-runs"
CAPABILITIES = "/v1/capabilities"
OPENAPI = "/v1/openapi.json"
""" The statuses that do not change (`RunStatus` in the document). """
TERMINAL_STATUSES = ("completed", "partial", "failed", "cancelled")
PROBLEM_MEDIA_TYPE = "application/problem+json"


class ApiProblem(Exception):
    """
    A problem of RFC 9457 that the API gave. `code` is the last part of the `type` URI, for example `bad_request`.
    `path`, `minimum` and `issues` are the members that a bad request can have.
    """

    def __init__(self, status: int, body: dict):
        super().__init__(f"HTTP {status} {body.get('type', '')}: {body.get('detail', '')}".strip())
        self.status = status
        self.body = body
        self.type = body.get("type", "")
        self.code = self.type.rsplit("/", 1)[-1]
        self.title = body.get("title")
        self.detail = body.get("detail", "")
        self.instance = body.get("instance")
        self.path = body.get("path")
        self.minimum = body.get("minimum")
        self.issues = body.get("issues")


class ApiTransportError(Exception):
    """ The API gave no HTTP answer: a refused connection, a timeout, or an answer that is not JSON. """


def _decode(payload: bytes):
    if not payload:
        return None
    return json.loads(payload)


class Client:
    """
    The client of one API. `origin` is `http://HOST:PORT` without a path. `api_key` is `None` for an open API.
    `attempts` is the number of attempts of a request that can repeat. The client makes no use of a proxy.
    """

    def __init__(self, origin: str, *, api_key: str | None = None, timeout: float = 30.0, attempts: int = 3, retry_wait: float = 0.5, sleep=time.sleep):
        self.origin = origin.rstrip("/")
        self._api_key = api_key or None
        self._timeout = timeout
        self._attempts = max(1, attempts)
        self._retry_wait = retry_wait
        self._sleep = sleep
        # A request of a benchmark goes to the origin that the caller named, and to no proxy of the environment.
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    @property
    def authorization(self) -> str | None:
        return None if self._api_key is None else f"Bearer {self._api_key}"

    def request(self, method: str, path: str, *, body=None, idempotency_key: str | None = None):
        """
        Sends one request and returns the status, the headers and the decoded body. A problem of the API raises
        `ApiProblem`. A failure of the transport raises `ApiTransportError` after the last attempt.
        """
        headers = {"Accept": "application/json"}
        if self._api_key is not None:
            headers["Authorization"] = self.authorization
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if idempotency_key is not None:
            headers["Idempotency-Key"] = idempotency_key
        last: Exception | None = None
        for attempt in range(self._attempts):
            if attempt > 0:
                self._sleep(self._retry_wait * attempt)
            request = urllib.request.Request(self.origin + path, data=data, headers=headers, method=method)
            try:
                with self._opener.open(request, timeout=self._timeout) as response:
                    return response.status, dict(response.headers), _decode(response.read())
            except urllib.error.HTTPError as error:
                with error:
                    payload = error.read()
                    media_type = error.headers.get("Content-Type", "")
                problem = _decode(payload) if media_type.split(";")[0].strip() == PROBLEM_MEDIA_TYPE else None
                if isinstance(problem, dict):
                    raise ApiProblem(error.code, problem) from None
                raise ApiTransportError(f"{method} {path} gave HTTP {error.code} without a problem document.") from None
            except ApiTransportError:
                raise
            except (OSError, http.client.HTTPException, ValueError) as error:
                # `URLError`, a timeout, a connection that ended, or a success body that is not valid JSON.
                last = error
        raise ApiTransportError(f"{method} {path} got no answer from {self.origin} in {self._attempts} attempts: {last}") from last

    def _get(self, path: str):
        return self.request("GET", path)[2]

    def openapi(self) -> dict:
        """ The published OpenAPI document. """
        return self._get(OPENAPI)

    def capabilities(self) -> dict:
        """ `RunCapabilities`: the writer modes, the label of the default writer and the ceiling limits. """
        return self._get(CAPABILITIES)

    def create_run(self, request: dict, idempotency_key: str) -> dict:
        """ `POST /v1/research-runs`. The result is the run of `202`. """
        return self.request("POST", RUNS, body=request, idempotency_key=idempotency_key)[2]

    @staticmethod
    def _path(run_id: str, suffix: str = "") -> str:
        return f"{RUNS}/{urllib.parse.quote(run_id, safe='')}{suffix}"

    def get_run(self, run_id: str) -> dict:
        """ The snapshot of a run: `ResearchRun`. """
        return self._get(self._path(run_id))

    def list_events(self, run_id: str, after: int = 0, limit: int = 100) -> list:
        """ The events of a run above the sequence number `after`, in their order. """
        return self._get(self._path(run_id, f"/events?after={int(after)}&limit={int(limit)}"))["data"]

    def get_report(self, run_id: str) -> dict:
        """ The persisted report of a run with its verification status. `report` is `null` until the run has one. """
        return self._get(self._path(run_id, "/report"))

    def cancel_run(self, run_id: str) -> dict:
        """ `POST /v1/research-runs/{id}/actions/cancel`. The action is idempotent. The result is the run. """
        return self.request("POST", self._path(run_id, "/actions/cancel"))[2]

    def list_runs(self, limit: int = 100) -> list:
        """ The runs of the owner, the newest first. """
        return self._get(f"{RUNS}?limit={int(limit)}")["data"]
