"""A stand-in for the APIs of the judges in the tests of the adapters. It makes no paid call.

It is a server of the standard library on a free port of the loopback interface. `script` maps the path of a request to
its answers, in their order. Each answer is `(status, payload)`, or `DROP` to close the connection without an answer.
A request takes the next answer of its path, and the last answer repeats. The server records each request with its
method, its headers and its body.
"""

import http.server
import json
import threading

DROP = object()


class JudgeApiStub:
    def __init__(self, script: dict):
        self.script = {path: list(answers) for path, answers in script.items()}
        self.requests: list[tuple[str, str, dict, object]] = []
        self._taken: dict[str, int] = {}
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

    def bodies(self) -> list[dict]:
        """ The JSON body of each request, in their order of arrival. """
        with self._lock:
            return [body for _, _, _, body in self.requests]


def answer_of(stub, method: str, path: str, headers: dict, body: bytes):
    """ The answer to one request: `(status, payload)`, or `None` to close the connection. """
    with stub._lock:
        stub.requests.append((method, path, dict(headers), json.loads(body) if body else None))
        if path not in stub.script:
            return 404, {"error": {"message": f"The stand-in has no path {path}.", "type": "invalid_request_error"}}
        answers = stub.script[path]
        index = stub._taken.get(path, 0)
        stub._taken[path] = index + 1
        stated = answers[min(index, len(answers) - 1)]
    return None if stated is DROP else stated


class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *arguments):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        result = answer_of(self.server.stub, "POST", self.path, self.headers, body)
        if result is None:
            self.close_connection = True
            return
        status, payload = result
        media = "text/plain" if isinstance(payload, str) else "application/json"
        data = payload.encode("utf-8") if isinstance(payload, str) else json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", media)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
