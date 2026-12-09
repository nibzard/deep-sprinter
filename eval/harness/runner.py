"""The HTTP benchmark runner (spec.md §13.2, §13.3).

The research stage makes one run for each task of a manifest through `POST /v1/research-runs`. Only the prompt of the
task goes to the research system. The runner follows the progress of each run, and it fetches the persisted report
when the run ends. The grading stage is apart: it reads the stored reports and makes no run.

Both stages admit their work through one batch budget. A task or a grading call waits while other work in flight holds
a reservation. It starts when the available budget covers its estimate. It is refused when nothing is in flight and the
budget cannot cover the estimate.

The runner does not copy two defects of the upstream runner (`docs/upstream-inventory.md`, sections 7.2 and 7.7):

- A run that reaches the time limit of the runner is cancelled, and the runner waits for the terminal status before it
  writes the result. So a timed-out task cannot continue to spend after its result exists.
- The run record and the result of each task state the cache condition.
"""

from dataclasses import dataclass
from datetime import datetime
import hashlib
import json
from pathlib import Path
import time

from . import batch, client as client_module, grading, judges, legacy
from .budget import MICRO_USD, RESEARCH, BatchBudget, to_micro
from .client import ApiProblem, ApiTransportError, Client, TERMINAL_STATUSES

HARNESS_TYPE = "massively_parallel"
""" The research mode of spec.md (`fast` or `deep`) for each `depth` of the API. """
MODES = {"quick": "fast", "deep": "deep"}
OPTIMIZE_FOR = ("latency", "balanced", "quality")
WRITER_MODES = ("default", "sota")
DEFAULT_CONCURRENCY = 4
DEFAULT_POLL_INTERVAL = 1.0
""" The time that the runner adds to the wall-clock limit of a run, so that the deadline of the service ends the run. """
TIMEOUT_MARGIN_SECONDS = 60
""" Observations of one run that can fail in a row before the runner stops the run. """
MAX_POLL_FAILURES = 3
CANCEL_ATTEMPTS = 3
CANCEL_WAIT_SECONDS = 2.0
SERVICE_CACHE = "The service keeps no browse cache across runs."
RUN_STATUSES = {"completed": batch.COMPLETED, "partial": batch.PARTIAL, "failed": batch.FAILED, "cancelled": batch.CANCELLED}
""" The problems that are about the deployment. Each task of a batch would get the same problem. """
BATCH_PROBLEMS = ("unauthorized", "harness_unavailable", "method_not_allowed", "unsupported_media_type", "internal_error")


@dataclass(frozen=True)
class HttpOptions:
    """
    The options of an HTTP batch. `api` is the origin of the API, for example `http://127.0.0.1:3001`. `api_key` is
    `None` for an open API. `retrieval` states the retrieval conditions of the deployment, such as its search
    providers.
    """

    api: str
    output: Path
    retrieval: str
    api_key: str | None = None
    manifest: Path = batch.MANIFESTS / "development-v1.json"
    cache: Path = batch.DEFAULT_CACHE
    limit: int | None = None
    depth: str = "quick"
    optimize_for: str = "balanced"
    writer_mode: str = "default"
    sota_writer_label: str | None = None
    max_cost_usd: float | None = None
    max_wall_clock_ms: int | None = None
    budget_usd: float = batch.DEFAULT_BUDGET_USD
    concurrency: int = DEFAULT_CONCURRENCY
    timeout_seconds: float | None = None
    poll_interval_seconds: float = DEFAULT_POLL_INTERVAL
    # The seconds that a task waits before it starts, after the first tasks of the pool. A provider that limits the tokens of a minute needs them between two runs.
    pause_seconds: float = 0.0
    request_timeout_seconds: float = 15.0
    request_attempts: int = 3
    build: str | None = None
    conditions: tuple[tuple[str, str], ...] = ()


@dataclass(frozen=True)
class Plan:
    """ What each create request of a batch holds apart from the prompt, with the limits that the service enforces. """

    depth: str
    optimize_for: str
    writer_mode: str
    max_cost_usd: float
    max_wall_clock_ms: int
    timeout_seconds: float
    capabilities: dict

    @property
    def mode(self) -> str:
        """ The research mode of spec.md: `fast` for the depth `quick`, and `deep`. """
        return MODES[self.depth]

    def request(self, prompt: str) -> dict:
        """ The body of one create request. `prompt` is the only member that comes from the task. """
        return {
            "topic": prompt,
            "depth": self.depth,
            "optimizeFor": self.optimize_for,
            "harness": {
                "type": HARNESS_TYPE,
                "reportWriterMode": self.writer_mode,
                "maxCostUsd": self.max_cost_usd,
                "maxWallClockMs": self.max_wall_clock_ms,
            },
        }


def check_options(options: HttpOptions) -> None:
    if options.depth not in MODES:
        raise ValueError(f"Unknown depth {options.depth!r}. Use quick or deep.")
    if options.optimize_for not in OPTIMIZE_FOR:
        raise ValueError(f"optimize_for must be one of {', '.join(OPTIMIZE_FOR)}.")
    if options.writer_mode not in WRITER_MODES:
        raise ValueError(f"writer_mode must be one of {', '.join(WRITER_MODES)}.")
    if options.writer_mode == "sota" and not (options.sota_writer_label or "").strip():
        # `/v1/capabilities` names the default writer only. Without the label of the frontier writer, no later
        # comparison can state whether the judge is of another family than that writer.
        raise ValueError("--writer-mode sota needs --sota-writer-label: the model that writes the reports.")
    if not options.retrieval.strip():
        raise ValueError("State the retrieval conditions of the batch in --retrieval.")
    if options.concurrency < 1:
        raise ValueError("concurrency must be 1 or more.")
    if options.limit is not None and options.limit < 1:
        raise ValueError("limit must be 1 or more.")
    if options.budget_usd <= 0:
        raise ValueError("The budget of a batch must be above zero.")
    if options.poll_interval_seconds <= 0:
        raise ValueError("poll-interval-s must be above zero.")
    if options.pause_seconds < 0:
        raise ValueError("pause-s must be zero or more.")
    for name, value in (("max-cost-usd", options.max_cost_usd), ("max-wall-clock-ms", options.max_wall_clock_ms)):
        if value is not None and value <= 0:
            raise ValueError(f"{name} must be above zero.")


def plan_of(client: Client, options: HttpOptions) -> Plan:
    """
    Reads the capabilities of the deployment and computes the limits of each run. A limit of the options lowers the
    ceiling of the preset. The service refuses a limit that cannot cover the minimum work.
    """
    capabilities = client.capabilities()
    if options.writer_mode == "sota" and not capabilities.get("sotaAvailable"):
        raise ValueError("This deployment has no SOTA writer. Use --writer-mode default.")
    preset = capabilities["limits"][MODES[options.depth]]
    max_cost = options.max_cost_usd if options.max_cost_usd is not None else preset["maxCostUsd"]
    max_wall = options.max_wall_clock_ms if options.max_wall_clock_ms is not None else preset["maxWallClockMs"]
    # A value above the ceiling of the preset does not raise that ceiling.
    max_cost = min(max_cost, preset["maxCostUsd"])
    max_wall = min(max_wall, preset["maxWallClockMs"])
    timeout = options.timeout_seconds
    if timeout is None:
        timeout = max_wall / 1000 + TIMEOUT_MARGIN_SECONDS
    return Plan(options.depth, options.optimize_for, options.writer_mode, max_cost, max_wall, timeout, capabilities)


def scope_of(problem: ApiProblem) -> str:
    """
    `task` when the problem is about the prompt of one task. `batch` when the problem is about the deployment, or
    about a member of the request that each task sends, such as an unavailable harness or a limit below the minimum.
    """
    if problem.code != "bad_request":
        return "batch" if problem.code in BATCH_PROBLEMS else "task"
    paths = [problem.path] if problem.path else [issue.get("path", "") for issue in problem.issues or []]
    return "task" if paths and all(path.replace("[", ".").split(".")[0] == "topic" for path in paths) else "batch"


def seconds_between(start, end) -> float | None:
    """ The seconds from one time of the API to a later one. `None` when a value has another shape. """
    try:
        return round((datetime.fromisoformat(end) - datetime.fromisoformat(start)).total_seconds(), 3)
    except (TypeError, ValueError):
        return None


def _micro(value) -> int | None:
    """ An amount of USD in micro-USD. `None` for a value that is not an amount of USD. """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        return to_micro(value)
    except ValueError:
        return None


def charge_of(run) -> tuple[float | None, float]:
    """
    The charge of a run that its `usage` states: the known charge, and the part that is not known. That part is the
    cost of the reservations that are in flight, and of the calls that reached their provider and stated no charge
    (`uncertainCostUsd`, since T096). The known charge is `None` when the API states no `usage`, or no total.
    """
    usage = run.get("usage") if isinstance(run, dict) else None
    if not isinstance(usage, dict):
        return None, 0.0
    known = _micro(usage.get("estimatedCostUsd"))
    pending = _micro(usage.get("pendingReservationCostUsd")) if known is not None else None
    if pending is None:
        return None, 0.0
    # A build before T096 states no `uncertainCostUsd`. Its calls that stated no charge stay in no sum that the runner reads.
    uncertain = _micro(usage.get("uncertainCostUsd")) or 0
    return known / MICRO_USD, (pending + uncertain) / MICRO_USD


def _ended(run) -> bool:
    """ True when `run` is a snapshot that states a terminal status. """
    return isinstance(run, dict) and run.get("status") in TERMINAL_STATUSES


def stop_run(client: Client, run_id: str, *, sleep=time.sleep, clock=time.monotonic) -> dict:
    """
    Stops a run and waits for its terminal status. The cancel action is idempotent, so the runner can repeat it.
    `confirmed` is true only when the API stated a terminal status, or stated that it has no such run. `run` is the
    last snapshot that states that status. It is `None` when the stop is not confirmed, or when the API has no such run.
    """
    started = clock()
    result = {"requested": False, "confirmed": False, "run": None, "error": None}
    run = None
    for attempt in range(CANCEL_ATTEMPTS):
        if attempt > 0:
            sleep(CANCEL_WAIT_SECONDS)
        try:
            run = client.cancel_run(run_id)
        except ApiProblem as problem:
            if problem.status == 404:
                # The API has no such run, so no work of it can continue.
                result.update(requested=True, confirmed=True, error=None)
            else:
                # Another problem does not change by a repetition.
                result["error"] = f"{problem.code}: {problem.detail}"
            break
        except ApiTransportError as error:
            result["error"] = str(error)
        else:
            # The service commits the cancelled run before it answers the cancel.
            result.update(requested=True, error=None)
            if _ended(run):
                result["confirmed"] = True
                break
    if result["requested"] and not result["confirmed"] and result["error"] is None:
        result["error"] = f"The API stated no terminal status for the run after {CANCEL_ATTEMPTS} cancel requests."
    if result["confirmed"] and run is not None:
        # One read confirms the status that the cancel stated. A read that fails does not change it.
        try:
            latest = client.get_run(run_id)
        except (ApiProblem, ApiTransportError):
            latest = None
        if _ended(latest):
            run = latest
        elif latest is not None:
            # The read contradicts the cancel. The run can be in flight, so the snapshot of the cancel is not a result.
            run = None
            result.update(confirmed=False, error=f"The API states the status {latest.get('status')!r} for the run after the cancel.")
    result["run"] = run if _ended(run) else None
    return {**result, "seconds": round(clock() - started, 3)}


def _observation(run: dict, at: float) -> dict:
    return {
        "at_seconds": at,
        "status": run.get("status"),
        "phase": run.get("phase"),
        "stats": run.get("stats"),
        "findings": len(run.get("findings") or []),
        "event_watermark": run.get("eventWatermark"),
    }


def research_task(client: Client, entry, position: int, plan: Plan, *, batch_id: str, output, budget: BatchBudget, stop: batch.Stopped, poll_interval: float, clock=time.monotonic, sleep=time.sleep) -> dict:
    """ The research stage of one task: admit, create, follow, fetch the report, and charge the reservation. """
    label = f"{entry[0]}:{entry[2].id}"
    admission, waited = batch.admit(budget, plan.max_cost_usd, RESEARCH, label, stop=stop)
    if admission is None:
        if stop.reason is not None:
            return batch.result_of(entry, batch.NOT_ADMITTED, reason=stop.reason, detail=stop.detail, spend=None)
        return batch.result_of(
            entry,
            batch.NOT_ADMITTED,
            reason="budget",
            detail=f"The available budget ({budget.available_usd:.6f} USD) is below the {plan.max_cost_usd:.6f} USD that one run reserves, and no run is in flight.",
            spend=None,
            budget_wait_seconds=waited,
        )
    state = {"run_id": None}
    stopped = None
    try:
        return _research(client, entry, position, plan, batch_id=batch_id, output=output, stop=stop, poll_interval=poll_interval, clock=clock, sleep=sleep, admission=admission, state=state, waited=waited)
    except BaseException as error:
        # A defect of the runner or an interrupt came after the admission. The charge of the run is not known, so the
        # reservation stays charged, and the run stops before anything else happens.
        admission.settle()
        detail = f"{type(error).__name__}: {error}."
        if state["run_id"] is not None:
            try:
                stopped = stop_run(client, state["run_id"], clock=clock, sleep=sleep)
            except Exception as stop_error:
                stopped = {"requested": None, "confirmed": False, "run": None, "error": f"{type(stop_error).__name__}: {stop_error}"}
            if not stopped["confirmed"]:
                detail = f"{detail} The runner did not confirm the end of the run: {stopped['error']}"
        if not isinstance(error, Exception):
            # An interrupt ends the batch. The other tasks in flight stop at their next observation.
            stop.stop("interrupted", batch.INTERRUPTED_DETAIL)
            raise
        # A defect of the runner would repeat for each task, so the batch admits no new task.
        stop.stop("runner_error", detail)
        return batch.result_of(
            entry,
            batch.FAILED,
            reason="runner_error",
            detail=detail,
            spend=admission.spend(),
            run_id=state["run_id"],
            stop_confirmed=stopped["confirmed"] if stopped is not None else None,
            budget_wait_seconds=waited,
        )


def _research(client: Client, entry, position: int, plan: Plan, *, batch_id: str, output, stop: batch.Stopped, poll_interval: float, clock, sleep, admission, state: dict, waited: float) -> dict:
    benchmark, _, task = entry
    key = f"bench-{batch_id}-{position:02d}"
    request = plan.request(task.prompt)
    # The latency starts at the create request. The wait for the budget of the batch is apart.
    started = clock()
    extra = {"run_id": None, "idempotency_key": key, "request": request, "budget_wait_seconds": waited}
    try:
        created = client.create_run(request, key)
    except ApiProblem as problem:
        detail = problem.detail
        if problem.status >= 500:
            # The service commits the run before it builds its answer, so a problem of 500 or above can come after the
            # commit. The limits of that run bound its spend.
            admission.settle()
            detail = f"The API gave a problem of HTTP {problem.status} to the create request. A run can exist with the idempotency key {key}: {problem.code}: {problem.detail}"
        else:
            # The service made no run, so nothing was spent.
            admission.release()
        if scope_of(problem) == "batch":
            stop.stop("api_error", f"{problem.code}: {problem.detail}")
        return batch.result_of(entry, batch.FAILED, reason=problem.code, detail=detail, spend=admission.spend(), **extra)
    except ApiTransportError as error:
        # The create request can have made a run before the answer was lost. The limits of that run bound its spend.
        admission.settle()
        return batch.result_of(
            entry,
            batch.FAILED,
            reason="transport",
            detail=f"The API gave no answer to the create request. A run can exist with the idempotency key {key}: {error}",
            spend=admission.spend(),
            **extra,
        )
    run_id = created.get("id") if isinstance(created, dict) else None
    if not isinstance(run_id, str) or not run_id:
        # The API answered with no identifier. A run can exist, so the reservation stays charged.
        admission.settle()
        stop.stop("api_error", "The API answered a create request with no identifier of a run.")
        return batch.result_of(entry, batch.FAILED, reason="no_run_id", detail="The API answered the create request with no identifier of a run.", spend=admission.spend(), **extra)
    state["run_id"] = run_id
    extra["run_id"] = run_id
    created_seconds = round(clock() - started, 3)
    progress = [_observation(created, created_seconds)]
    # The service enforces the limit of the run. A limit above the reservation lets the run spend more than the batch reserved.
    limits = created.get("limits")
    enforced = _micro(limits.get("maxCostUsd")) if isinstance(limits, dict) else None
    cause = "limit_above_reservation" if enforced is not None and enforced > admission.micro_usd else None
    cursor = 0
    first_finding = None
    failures = 0
    ended = None
    while ended is None and cause is None:
        if stop.reason == "interrupted":
            cause = "interrupted"
            break
        elapsed = clock() - started
        failure = None
        try:
            run = client.get_run(run_id)
            events = client.list_events(run_id, after=cursor)
        except ApiProblem as problem:
            if problem.status == 404:
                # The API has no such run any more, so no work of it can continue.
                progress.append({"at_seconds": round(elapsed, 3), "error": problem.detail})
                ended = {"id": run_id, "status": "cancelled", "stopReason": "deleted", "createdAt": created.get("createdAt")}
                break
            failure = str(problem)
        except ApiTransportError as error:
            failure = str(error)
        if failure is not None:
            progress.append({"at_seconds": round(elapsed, 3), "error": failure})
            failures += 1
            if failures >= MAX_POLL_FAILURES:
                cause = "unreachable"
                break
            sleep(poll_interval)
            continue
        failures = 0
        at = round(clock() - started, 3)
        progress.append(_observation(run, at))
        for event in events:
            progress.append({"event": event.get("id"), "type": event.get("type"), "at_seconds": at, "created_at": event.get("createdAt")})
            if first_finding is None and event.get("type") == "finding.upserted":
                first_finding = (at, seconds_between(run.get("createdAt"), event.get("createdAt")))
            if isinstance(event.get("id"), int):
                cursor = max(cursor, event["id"])
        if run.get("status") in TERMINAL_STATUSES:
            ended = run
        elif clock() - started >= plan.timeout_seconds:
            cause = "timeout"
        else:
            sleep(poll_interval)

    stopped = None
    if ended is None:
        # The time limit of the runner ended, the API gave no answer, the batch ended at an interrupt, or the limit
        # of the run is above the reservation. The runner stops the run, and it waits for the terminal status before
        # the result exists.
        stopped = stop_run(client, run_id, clock=clock, sleep=sleep)
        ended = stopped["run"]
        if stopped["confirmed"] and ended is None:
            ended = {"id": run_id, "status": "cancelled", "stopReason": "deleted", "createdAt": created.get("createdAt")}
        if cause == "unreachable":
            stop.stop("api_unreachable", f"The API gave no answer to {MAX_POLL_FAILURES} observations of a run in a row.")
        elif cause == "limit_above_reservation":
            stop.stop("api_error", f"The service enforces a limit of {enforced / MICRO_USD} USD for a run, above the {admission.usd} USD that the batch reserves.")
    if cause is None:
        status = RUN_STATUSES[ended["status"]]
        if status == batch.COMPLETED:
            reason, detail = None, None
        elif ended.get("stopReason") == "deleted":
            reason, detail = "deleted", "The API stated that it has no such run."
        else:
            reason = "cancelled" if status == batch.CANCELLED else ended.get("stopReason") or status
            detail = f"The run ended with the status {ended['status']}."
    else:
        status = {"timeout": batch.TIMED_OUT, "interrupted": batch.CANCELLED}.get(cause, batch.FAILED)
        reason = cause
        detail = {
            "timeout": "The runner cancelled the run at its time limit.",
            "unreachable": f"The API gave no answer to {MAX_POLL_FAILURES} observations in a row. The runner asked to cancel the run.",
            "interrupted": batch.INTERRUPTED_DETAIL,
            "limit_above_reservation": f"The service enforces a limit above the {admission.usd} USD that the batch reserved. The runner cancelled the run.",
        }[cause]
        if stopped is not None and not stopped["confirmed"]:
            detail = f"{detail} The API did not confirm the terminal status: {stopped['error']}"

    end = ended or {}
    report_text, verification, report_error = None, None, None
    if ended is None:
        # The API did not confirm the terminal status. The report of a run in flight is not a result.
        report_error = "The runner did not read the report of a run whose terminal status the API did not confirm."
    elif ended.get("stopReason") != "deleted":
        # The API stated that it has no such run, so the runner does not ask for its report.
        try:
            fetched = client.get_report(run_id)
            report_text, verification = fetched.get("report"), fetched.get("verificationStatus")
        except (ApiProblem, ApiTransportError) as error:
            # The run has a report on the service, but the runner did not get it. The task has no report to grade.
            report_error = str(error)
            status, reason = batch.FAILED, "report_not_fetched"
            detail = f"The run ended with the status {ended['status']}, but its report was not fetched: {report_error}"
    known, pending = charge_of(ended)
    admission.settle(known, pending_usd=pending)
    total = round(clock() - started, 3)
    report = None
    if report_error is None and isinstance(report_text, str) and report_text.strip():
        report = batch.file_of(output, batch.REPORTS, benchmark, task.id, ".md")
        report.parent.mkdir(parents=True, exist_ok=True)
        report.write_text(report_text, encoding="utf-8")
    elif status == batch.COMPLETED:
        # A run that ended without a report leaves nothing to grade.
        status, reason = batch.FAILED, "no_report"
        detail = f"The run ended with the status {end['status']}, but it has no report."

    run_status = end.get("status")
    batch.write_json(
        batch.file_of(output, batch.REPORTS, benchmark, task.id, ".usage.json"),
        {
            "benchmark": benchmark,
            "id": task.id,
            "row": task.row,
            "run_id": run_id,
            "idempotency_key": key,
            "request": request,
            "run_status": run_status,
            "stop_reason": end.get("stopReason"),
            "runner_status": status,
            "reason": reason,
            "detail": detail,
            "verification_status": verification,
            "report_error": report_error,
            "limits": end.get("limits"),
            "timings": end.get("timings"),
            "coverage": end.get("coverage"),
            "usage": end.get("usage"),
            "stop": stopped,
            "created_at": created.get("createdAt"),
            "ended_at": end.get("updatedAt"),
            "latency_seconds": {
                "create": created_seconds,
                "total": total,
                "service": seconds_between(created.get("createdAt"), end.get("updatedAt")),
                "first_finding": first_finding[0] if first_finding else None,
                "first_finding_event": first_finding[1] if first_finding else None,
            },
            "cache": SERVICE_CACHE,
            "observations": len(progress),
        },
    )
    batch.file_of(output, batch.REPORTS, benchmark, task.id, ".progress.jsonl").write_text(
        "".join(json.dumps(line, ensure_ascii=False) + "\n" for line in progress), encoding="utf-8"
    )
    return batch.result_of(
        entry,
        status,
        reason=reason,
        detail=detail,
        report=batch.relative(output, report),
        leaked_links=batch.leaked_links_of(report_text) if report is not None else [],
        seconds=total,
        spend=admission.spend(),
        **extra,
        run_status=run_status,
        stop_reason=end.get("stopReason"),
        verification_status=verification,
        stop_confirmed=stopped["confirmed"] if stopped is not None else None,
        first_finding_seconds=first_finding[0] if first_finding else None,
        first_finding_event_seconds=first_finding[1] if first_finding else None,
        cache=SERVICE_CACHE,
    )


def run_record(options: HttpOptions, plan: Plan, batch_id: str, build: dict, client: Client, manifest: dict, sha256: str, entries) -> dict:
    """ `run.json`: the conditions of the batch. """
    try:
        document = client.openapi()
    except (ApiProblem, ApiTransportError):
        document = None
    label = options.sota_writer_label.strip() if options.writer_mode == "sota" else plan.capabilities.get("defaultWriterLabel")
    return {
        "version": batch.VERSION,
        "kind": "http",
        "batch_id": batch_id,
        "started_at": batch.utc_now(),
        "build": build,
        "system": {
            "name": "deep-sprinter",
            "harness": HARNESS_TYPE,
            "path": f"POST {client_module.RUNS}",
            "api_origin": client.origin,
            "openapi_version": document.get("info", {}).get("version") if document else None,
            "openapi_sha256": hashlib.sha256(json.dumps(document, sort_keys=True).encode("utf-8")).hexdigest() if document else None,
        },
        "research_mode": plan.mode,
        "depth": plan.depth,
        "optimize_for": plan.optimize_for,
        "writer_mode": plan.writer_mode,
        # The model that writes the reports: the frontier writer in the mode `sota`, and the research model otherwise.
        # A comparison needs the family of that model (spec.md §13.3).
        "writer_label": label,
        "writer_family": judges.family_of(label, judges.Registry()),
        "limits": {"max_cost_usd": plan.max_cost_usd, "max_wall_clock_ms": plan.max_wall_clock_ms},
        "ceiling_limits": plan.capabilities["limits"][plan.mode],
        "request": plan.request("<the prompt of the task>"),
        "retrieval": {"conditions": options.retrieval, "cache": SERVICE_CACHE, "concurrency": options.concurrency},
        "conditions": dict(options.conditions),
        "timeout_seconds": plan.timeout_seconds,
        "poll_interval_seconds": options.poll_interval_seconds,
        "pause_seconds": options.pause_seconds,
        "manifest": batch.manifest_of(manifest, sha256),
        "tasks": [{"benchmark": benchmark, "id": task.id, "row": task.row} for benchmark, _, task in entries],
        "budget_usd": options.budget_usd,
        "judge": None,
        "legacy_baseline": legacy.baseline_of(manifest.get("upstream_commit")),
    }


def http_batch(options: HttpOptions, *, judge=None, client: Client | None = None, batch_id: str | None = None, clock=time.monotonic, sleep=time.sleep) -> dict:
    """
    Runs one HTTP batch and returns its summary. The output directory is new. The grading stage runs after the
    research stage only when `judge` is given, and it reads the stored reports only. `batch_id` is the identifier of
    the batch. Without it, the batch gets one.
    """
    check_options(options)
    manifest, sha256, entries = batch.tasks_of(options.manifest, options.cache, options.limit)
    build = batch.build_record(batch.EVAL, options.build)
    client = client or Client(options.api, api_key=options.api_key, timeout=options.request_timeout_seconds, attempts=options.request_attempts)
    try:
        plan = plan_of(client, options)
    except ApiProblem as problem:
        raise ValueError(f"The API at {client.origin} refused a read before the batch: {problem.code}: {problem.detail}") from None
    except ApiTransportError as error:
        raise ValueError(f"The API at {client.origin} gave no answer before the batch: {error}") from None
    # Each check is above. The output directory comes into being when the batch starts.
    output = batch.prepare_output(options.output)
    print(f"Output: {output}", flush=True)
    batch_id = batch_id or batch.new_batch_id()
    budget = BatchBudget(options.budget_usd)
    run = run_record(options, plan, batch_id, build, client, manifest, sha256, entries)
    batch.write_json(output / batch.RUN_FILE, run)
    stop = batch.Stopped()
    stop.add_waker(budget.wake)

    def work(position, entry):
        # The first tasks fill the pool. Each later task takes the slot of a task that ended, and it waits there first.
        if position >= options.concurrency and options.pause_seconds > 0:
            sleep(options.pause_seconds)
        return research_task(
            client, entry, position, plan, batch_id=batch_id, output=output, budget=budget, stop=stop,
            poll_interval=options.poll_interval_seconds, clock=clock, sleep=sleep,
        )

    recorder = batch.Recorder(output, budget)
    try:
        results = batch.in_pool(entries, work, concurrency=options.concurrency, recorder=recorder, on_interrupt=lambda: stop.stop("interrupted", batch.INTERRUPTED_DETAIL))
    except KeyboardInterrupt:
        # The runs in flight are stopped before their result. The grading stage does not run.
        return batch.finish(output, run, recorder.results(entries), budget)
    if judge is not None:
        run["judge"] = grading.describe(judge)
        batch.write_json(output / batch.RUN_FILE, run)
        results = grading.grade_batch(judge, entries, output, budget, results, stop=stop)
    return batch.finish(output, run, results, budget)
