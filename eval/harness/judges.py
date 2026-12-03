"""The judges of the two benchmarks (T043): the adapters of the providers and the configuration that pins them.

A judge reads the stored report of one task, and it states whether the report meets one criterion. `eval/judges.json`
is the committed configuration. It pins each judge: its provider, its model, its endpoint, its prompts, its settings
and its prices.

Two rules of the repair of T043 apply to each adapter:

- A response that is not a verdict is an error, and it is never a verdict `met=false`. The adapter makes a new
  attempt after a response that does not parse and after a failure that a new attempt can change. After the last
  attempt, the error ends the grading of that task.
- The configuration of a judge states all that can change a verdict. `grading.judge_sha256` makes it a part of the
  key of the cache of the verdicts.

This module uses the standard library only.
"""

import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import time
import urllib.error
import urllib.request

from . import grading
from .grading import Judge, Verdict

EVAL = Path(__file__).resolve().parents[1]
REGISTRY = EVAL / "judges.json"
ADAPTERS = ("chat", "jev")
""" The members of the configuration of a judge: all that can change a verdict. """
CONFIGURATION = ("provider", "model", "endpoint", "settings", "prompts")
""" The settings of a chat judge that go into the request apart from the limit of the output. """
GENERATION_SETTINGS = ("reasoning_effort", "temperature")
""" The statuses that a new attempt can change: an empty answer of the provider, a limit of the rate, or a failure. """
RETRY_STATUS = frozenset({408, 429, 500, 502, 503, 504})
RETRY_WAIT_SECONDS = 2.0
""" The name of the question of one call of Jev. """
QUESTION = "met"
""" The tokens of Jev. The estimate stays above each count that the provider stated to T004 and to T034: a fixed part,
and one token for three ASCII characters that are not a digit, two for each digit and two for each other character. """
JEV_TOKENS_OF_REQUEST = 256
JEV_OUTPUT_TOKENS_PER_QUESTION = 32
ASCII_CHARACTERS_PER_TOKEN = 3
""" What the two benchmarks state for a verdict that is met and for one that is not met. """
STATUS = {"draco": ("met", "unmet"), "researchrubrics": ("satisfied", "not satisfied")}


class JudgeError(Exception):
    """
    A call of the judge that gave no verdict. `known_usd` is the charge of the call when the adapter knows it. It is
    `None` when the charge is not known, so the batch keeps the reservation of the call charged.
    """

    def __init__(self, message: str, *, known_usd: float | None = None):
        super().__init__(message)
        self.known_usd = known_usd


class JudgeResponseError(JudgeError):
    """ The provider answered, and no attempt gave a verdict. """


class JudgeRefused(JudgeError):
    """ The provider refused the request, or the report is too long for the judge. A new attempt has the same answer. """


_PLACEHOLDER = re.compile(r"\{\{|\}\}|\{([a-z_][a-z0-9_]*)\}")


def render(template: str, **members) -> str:
    """
    The text of a prompt. `{name}` is the member `name` of the call. `{{` and `}}` are one brace. The function reads
    the template one time, so the text of a member is not a template: a report with braces changes nothing else. A
    placeholder without a member is an error.
    """
    def replace(match: re.Match) -> str:
        token = match.group(0)
        if token in ("{{", "}}"):
            return token[0]
        name = match.group(1)
        if name not in members:
            raise ValueError(f"The prompt has the placeholder {{{name}}}, and the call gives no member with that name.")
        return str(members[name])

    return _PLACEHOLDER.sub(replace, template)


class Registry:
    """
    The configuration of the judges in one file. Each prompt file must match the digest that the configuration
    states. So a change of a prompt is a change of the configuration of each judge that uses it, and the verdicts of
    that judge are not good for the new configuration.
    """

    def __init__(self, path=REGISTRY):
        self.path = Path(path)
        self.directory = self.path.parent
        self.data = json.loads(self.path.read_text(encoding="utf-8"))
        if self.data.get("version") != 1:
            raise ValueError(f"{self.path} is not a configuration of judges of version 1.")
        for prompt_id, prompt in self.data["prompts"].items():
            for member, file in prompt["files"].items():
                digest = hashlib.sha256((self.directory / file).read_bytes()).hexdigest()
                if digest != prompt["sha256"][member]:
                    raise ValueError(f"The file {file} of the prompt {prompt_id} does not match the digest in {self.path}.")
        for name, entry in self.data["judges"].items():
            # The batch reserves the estimate of a call before the call, so a judge needs a price above zero.
            if not entry["prices"]["input_usd_per_million"] > 0 and not entry["prices"]["output_usd_per_million"] > 0:
                raise ValueError(f"The judge {name} in {self.path} has no price above zero, so a call of the judge has no estimate.")

    def __getitem__(self, name):
        return self.data[name]


def entry_of(registry: Registry, name: str) -> dict:
    """ The configuration of the judge `name`. """
    try:
        return registry["judges"][name]
    except KeyError:
        raise ValueError(f"The configuration {registry.path} has no judge {name!r}. It has: {', '.join(sorted(registry['judges']))}.") from None


def configuration_of(name: str, registry: Registry) -> dict:
    """ All that can change a verdict of the judge `name`. The attempts, the time limit and the prices are apart. """
    entry = entry_of(registry, name)
    return {
        "provider": entry["provider"],
        "model": entry["model"],
        "endpoint": entry["endpoint"],
        "settings": entry["settings"],
        "prompts": {benchmark: {"id": prompt_id, "sha256": registry["prompts"][prompt_id]["sha256"]} for benchmark, prompt_id in entry["prompts"].items()},
    }


def record_of(name: str, registry: Registry) -> dict:
    """ The judge `name` for the record of a batch and for a score. The key of the API is never a part of it. """
    entry = entry_of(registry, name)
    configuration = configuration_of(name, registry)
    return {
        **configuration,
        "name": name,
        "family": entry["family"],
        "judge_sha256": grading.configuration_sha256(name, configuration),
        "prices": entry["prices"],
        "context_tokens": entry["context_tokens"],
        "attempts": entry["transport"]["attempts"],
        "timeout_seconds": entry["transport"]["timeout_seconds"],
    }


def family_of(label, registry: Registry) -> str | None:
    """ The family of the model that `label` names, or `None` when no family of the configuration matches. """
    text = (label or "").lower()
    return next((family for family, stated in registry["families"].items() if any(part in text for part in stated["labels"])), None)


def check_use(registry: Registry, name: str, pilot: bool) -> None:
    """ The routine use of a judge waits for the check of the labels of T045. A measurement that is a pilot states it. """
    check = registry["human_check"]
    if check["status"] != "passed" and not pilot:
        raise ValueError(f"The judge {name} waits for the human check of {check['task']}. Pass --pilot for a measurement that is not a routine use.")


def _prompt(registry: Registry, prompt_id: str) -> dict:
    """ The prompt `prompt_id`: the digest of each of its files, and the content of each. A file `.json` is data. """
    stated = registry["prompts"][prompt_id]
    prompt = {"id": prompt_id, "sha256": dict(stated["sha256"])}
    for member, file in stated["files"].items():
        text = (registry.directory / file).read_text(encoding="utf-8")
        prompt[member] = json.loads(text) if file.endswith(".json") else text
    return prompt


def judge_of(name: str, *, registry: Registry | None = None, api_key: str | None = None, sleep=time.sleep) -> Judge:
    """
    The judge `name` of the configuration. Without `api_key`, the key is the value of the environment variable that
    the configuration names.
    """
    registry = registry if registry is not None else Registry()
    entry = entry_of(registry, name)
    key = api_key if api_key is not None else os.environ.get(entry["key_env"])
    if not key:
        raise ValueError(f"The judge {name} needs its key in the environment variable {entry['key_env']}.")
    prompts = {benchmark: _prompt(registry, prompt_id) for benchmark, prompt_id in entry["prompts"].items()}
    adapters = {"chat": ChatJudge, "jev": JevJudge}
    if entry["adapter"] not in adapters:
        raise ValueError(f"The judge {name} has the adapter {entry['adapter']!r}, and not one of {', '.join(ADAPTERS)}.")
    return adapters[entry["adapter"]](record_of(name, registry), prompts, api_key=key, sleep=sleep)


def _send(endpoint: str, body: dict, headers: dict, *, timeout: float) -> tuple[int, str]:
    """
    One request. The request goes to its endpoint and to no proxy of the environment. A failure of the transport raises
    the error of `urllib`. A status that is not a success is a result.
    """
    request = urllib.request.Request(
        endpoint,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "application/json", **headers},
        method="POST",
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as error:
        with error:
            return error.code, error.read().decode("utf-8", errors="replace")


def _stated(text: str, limit: int = 300) -> str:
    """ The message of an answer that is not a success: `detail`, `error.message` or `message`, or the start of the body. """
    try:
        value = json.loads(text)
    except ValueError:
        value = None
    message = None
    if isinstance(value, dict):
        error = value.get("error")
        message = value.get("detail") or (error.get("message") if isinstance(error, dict) else error) or value.get("message")
    return " ".join(str(message if message is not None else text).split())[:limit]


def _count(value) -> int | None:
    """ A count of tokens that an answer states. `None` for a value that is not a count. """
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def _unit(value) -> float | None:
    """ A number from 0 to 1. `None` for a value that is not one. """
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value <= 1 else None


def _tokens_of_jev(text: str) -> int:
    """ An estimate of the tokens that Jev counts in `text`. """
    plain = digits = other = 0
    for character in text:
        if ord(character) >= 0x80:
            other += 1
        elif "0" <= character <= "9":
            digits += 1
        else:
            plain += 1
    return -(-plain // ASCII_CHARACTERS_PER_TOKEN) + 2 * digits + 2 * other


class _Pinned(Judge):
    """
    The parts that the two adapters share. An adapter keeps no state of a call, so the threads of a batch can share one.
    """

    def __init__(self, record: dict, prompts: dict, *, api_key: str, sleep):
        self.name = record["name"]
        self._record = record
        self._prompts = prompts
        self._headers = {"Authorization": f"Bearer {api_key}"}
        self._attempts = max(1, int(record["attempts"]))
        self._timeout = float(record["timeout_seconds"])
        self._sleep = sleep

    def describe(self) -> dict:
        return dict(self._record)

    def configuration(self) -> dict:
        return {name: self._record[name] for name in CONFIGURATION}

    def _charge_of(self, envelope) -> float | None:
        """ The charge that the `usage` of an answer states. `None` when the answer states no complete count of tokens. """
        usage = envelope.get("usage") if isinstance(envelope, dict) else None
        if not isinstance(usage, dict):
            return None
        prices = self._record["prices"]
        input_tokens = _count(usage.get(self.INPUT_TOKENS))
        output_tokens = _count(usage.get(self.OUTPUT_TOKENS))
        if input_tokens is None or output_tokens is None:
            return None
        return (input_tokens * prices["input_usd_per_million"] + output_tokens * prices["output_usd_per_million"]) / 1_000_000

    def _call(self, label: str, body: dict, parse) -> Verdict:
        """
        Sends `body` until an answer gives a verdict or the attempts end. `parse` gives the verdict of an answer that
        parsed, or `None` with the problem of that answer. A response that is not a verdict makes a new attempt.
        """
        known, certain, problem = 0.0, True, "The adapter made no attempt."
        for attempt in range(1, self._attempts + 1):
            if attempt > 1:
                self._sleep(RETRY_WAIT_SECONDS * (attempt - 1))
            try:
                status, text = _send(self._record["endpoint"], body, self._headers, timeout=self._timeout)
            except (OSError, http.client.HTTPException) as error:
                # The request can have reached the provider, so its charge is not known.
                certain, problem = False, f"The provider gave no answer: {type(error).__name__}: {error}."
                continue
            if status != 200:
                stated = _stated(text)
                if status not in RETRY_STATUS:
                    # The provider refused the request before its model ran, so that attempt costs nothing.
                    raise JudgeRefused(f"{label}: the provider answered HTTP {status}: {stated}", known_usd=round(known, 6) if certain else None)
                certain, problem = False, f"The provider answered HTTP {status}: {stated}."
                continue
            try:
                envelope = json.loads(text)
            except ValueError:
                # The tokens of an answer that is not JSON can have a charge, and the answer states no count of them.
                certain, problem = False, "The answer is not JSON."
                continue
            charge = self._charge_of(envelope)
            if charge is None:
                certain = False
            else:
                known += charge
            verdict, problem = parse(envelope)
            if verdict is not None:
                # The verdict states the charge of each attempt when each of them is known.
                met, model, confidence, reasoning, tokens_used = verdict
                return Verdict(met, round(known, 6) if certain else None, model=model, confidence=confidence, reasoning=reasoning, tokens_used=tokens_used)
        raise JudgeResponseError(f"{label}: the judge {self.name} gave no verdict in {self._attempts} attempts. {problem}", known_usd=round(known, 6) if certain else None)


class ChatJudge(_Pinned):
    """
    The adapter of an API of chat completions in the shape of OpenAI, with Structured Outputs. One call sends the system
    prompt and the user prompt of the benchmark of the task, and it asks for the JSON of the response schema.
    """

    INPUT_TOKENS = "prompt_tokens"
    OUTPUT_TOKENS = "completion_tokens"

    def _charge_of(self, envelope) -> float | None:
        usage = envelope.get("usage") if isinstance(envelope, dict) else None
        if not isinstance(usage, dict) or _count(usage.get("prompt_tokens")) is None or _count(usage.get("completion_tokens")) is None:
            return None
        prices = self._record["prices"]
        details = usage.get("prompt_tokens_details")
        cached = _count(details.get("cached_tokens")) if isinstance(details, dict) else None
        # Without a count of the cached tokens, each input token has its full price. That price is the higher one.
        cached = 0 if cached is None else cached
        return (
            (_count(usage.get("prompt_tokens")) - cached) * prices["input_usd_per_million"]
            + cached * prices.get("cached_input_usd_per_million", prices["input_usd_per_million"])
            + _count(usage.get("completion_tokens")) * prices["output_usd_per_million"]
        ) / 1_000_000

    def estimate_usd(self, task, criterion) -> float:
        """ The highest charge of one call: the limit of the input and of the output, at the prices of the configuration. """
        prices, settings = self._record["prices"], self._record["settings"]
        tokens = self._record["context_tokens"]["request"] * prices["input_usd_per_million"] + settings["max_output_tokens"] * prices["output_usd_per_million"]
        return round(self._attempts * tokens / 1_000_000, 8)

    def _messages(self, task, criterion, report: str) -> list[dict]:
        """ The system prompt and the user prompt of one call. The judge gets the prompt of the task, the criterion and the report. """
        prompt = self._prompts[task.benchmark]
        if task.benchmark == "draco":
            members = {"criterion_type": "positive" if criterion.weight > 0 else "negative", "criterion": criterion.text, "query": task.prompt, "response": report}
        else:
            members = {"document_content": report, "rubric_title": criterion.text, "rubric_category": criterion.section, "rubric_weight": _weight(criterion.weight)}
        return [{"role": "system", "content": render(prompt["system"], **members)}, {"role": "user", "content": render(prompt["user"], **members)}]

    def judge(self, task, criterion, report: str) -> Verdict:
        settings = self._record["settings"]
        messages = self._messages(task, criterion, report)
        # A token has at least one byte, so the bytes of the request are above its count of tokens.
        size = sum(len(message["content"].encode("utf-8")) for message in messages)
        limit = self._record["context_tokens"]["request"]
        if size > limit:
            raise JudgeRefused(f"{task.benchmark}:{criterion.id}: the request has about {size} tokens at the most, above the limit of {limit} tokens of {self.name}.", known_usd=0.0)
        body = {
            "model": self._record["model"],
            "messages": messages,
            "response_format": {"type": "json_schema", "json_schema": {"name": "verdict", "strict": True, "schema": self._prompts[task.benchmark]["schema"]}},
            "max_completion_tokens": settings["max_output_tokens"],
            **{name: settings[name] for name in GENERATION_SETTINGS if name in settings},
        }
        benchmark = task.benchmark

        def parse(envelope: dict):
            try:
                content, model = _content_of(envelope)
                value = _object_in(content)
                met, reasoning, confidence = _status_in(benchmark, value)
            except ValueError as error:
                return None, f"The answer is not a verdict: {error}"
            usage = envelope.get("usage") if isinstance(envelope.get("usage"), dict) else {}
            tokens_used = sum(_count(usage.get(name)) or 0 for name in (self.INPUT_TOKENS, self.OUTPUT_TOKENS))
            return (met, model, confidence, reasoning, tokens_used or None), None

        return self._call(f"{benchmark}:{criterion.id}", body, parse)


class JevJudge(_Pinned):
    """
    The adapter of Jev (TypeSafe) with the System One protocol. One call sends the state of the criterion and one
    question of the type `noul`: the probability that the report meets the criterion. The verdict is `met` when that
    probability is at or above the threshold of the configuration.
    """

    INPUT_TOKENS = "input_tokens"
    OUTPUT_TOKENS = "output_tokens"

    def estimate_usd(self, task, criterion) -> float:
        """ The highest charge of one call: the limit of the tokens of a question, and the output of one question. """
        prices = self._record["prices"]
        tokens = self._record["context_tokens"]["question"] * prices["input_usd_per_million"] + JEV_OUTPUT_TOKENS_PER_QUESTION * prices["output_usd_per_million"]
        return round(self._attempts * tokens / 1_000_000, 8)

    def judge(self, task, criterion, report: str) -> Verdict:
        question = self._prompts[task.benchmark]["question"]
        if task.benchmark == "draco":
            state = {"query": task.prompt, "criterion_type": "positive" if criterion.weight > 0 else "negative", "criterion": criterion.text, "response": report}
        else:
            state = {"document": report, "criterion": criterion.text, "category": criterion.section}
        body = {
            "model": self._record["model"],
            "state": state,
            "questions": {QUESTION: {"type": "noul", "instructions": question["instructions"], "criteria": question["criteria"]}},
        }
        # The provider counts the tokens of the state for the request and again for its question.
        of_request = JEV_TOKENS_OF_REQUEST + _tokens_of_jev(json.dumps(body, ensure_ascii=False))
        of_question = JEV_TOKENS_OF_REQUEST + _tokens_of_jev(json.dumps(state, ensure_ascii=False)) + _tokens_of_jev(json.dumps(body["questions"][QUESTION], ensure_ascii=False))
        limit = min(self._record["context_tokens"]["request"], self._record["context_tokens"]["question"])
        if max(of_request, of_question) > limit:
            raise JudgeRefused(f"{task.benchmark}:{criterion.id}: the request has about {max(of_request, of_question)} tokens at the most, above the limit of {limit} tokens of {self.name}.", known_usd=0.0)
        threshold = self._record["settings"]["threshold"]

        def parse(envelope: dict):
            try:
                probability, model = _noul_in(envelope)
            except ValueError as error:
                return None, f"The answer is not a verdict: {error}"
            usage = envelope.get("usage") if isinstance(envelope.get("usage"), dict) else {}
            tokens_used = sum(_count(usage.get(name)) or 0 for name in (self.INPUT_TOKENS, self.OUTPUT_TOKENS))
            reasoning = f"{self.name} states a probability of {probability:.4f} that the report meets the criterion. The threshold is {threshold}."
            # The confidence is the probability that the verdict is the one that it states.
            return (probability >= threshold, model, round(max(probability, 1 - probability), 4), reasoning, tokens_used or None), None

        return self._call(f"{task.benchmark}:{criterion.id}", body, parse)


def _weight(weight: float) -> str:
    """ A weight as the prompt of ResearchRubrics states it: `3`, or `0.5`. """
    return str(int(weight)) if float(weight).is_integer() else str(weight)


def _content_of(envelope) -> tuple[str, str | None]:
    """ The content of the first choice of an answer of chat completions, and the model that answered. """
    choices = envelope.get("choices") if isinstance(envelope, dict) else None
    message = choices[0].get("message") if isinstance(choices, list) and choices and isinstance(choices[0], dict) else None
    if not isinstance(message, dict):
        raise ValueError("The answer states no message.")
    if message.get("refusal"):
        raise ValueError(f"The model refused the request: {str(message['refusal'])[:200]}")
    content = message.get("content")
    if not isinstance(content, str) or not content.strip():
        raise ValueError("The answer states no content.")
    model = envelope.get("model")
    return content, model if isinstance(model, str) else None


def _object_in(content: str) -> dict:
    """ The first JSON object of the content. The content can have a code fence around the object. """
    decoder = json.JSONDecoder()
    value = None
    for start in (0, content.find("{")):
        if start >= 0:
            try:
                value, _ = decoder.raw_decode(content, start)
            except ValueError:
                continue
            break
    if not isinstance(value, dict):
        raise ValueError("The answer states no JSON object.")
    return value


def _status_in(benchmark: str, value: dict) -> tuple[bool, str | None, float | None]:
    """ `met`, the reasoning and the confidence that the JSON object of an answer states. A ValueError states no verdict. """
    member = "criterion_status" if benchmark == "draco" else "verdict"
    stated = value.get(member)
    if not isinstance(stated, str):
        raise ValueError(f"The answer states no {member}.")
    met, not_met = STATUS[benchmark]
    status = " ".join(stated.lower().split())
    if status not in (met, not_met):
        raise ValueError(f"The answer states {stated!r} for {member}, and not {met!r} or {not_met!r}.")
    reasoning = value.get("explanation" if benchmark == "draco" else "reasoning")
    return status == met, reasoning if isinstance(reasoning, str) else None, _unit(value.get("confidence"))


def _noul_in(envelope) -> tuple[float, str | None]:
    """ The probability that the answer of Jev states for the question, and the model that answered. """
    answers = envelope.get("answers") if isinstance(envelope, dict) else None
    answer = answers.get(QUESTION) if isinstance(answers, dict) else None
    if not isinstance(answer, dict) or answer.get("type", "noul") != "noul":
        raise ValueError(f"The answer states no question {QUESTION} of the type noul.")
    probability = _unit(answer.get("noul"))
    if probability is None:
        raise ValueError(f"The answer states no probability from 0 to 1: {answer.get('noul')!r}.")
    model = envelope.get("model")
    return probability, model if isinstance(model, str) else None
