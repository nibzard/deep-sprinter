import copy
import json
import os
from pathlib import Path
import shutil
import tempfile
import threading
import unittest
from unittest import mock

from eval.harness import batch, grading, judges, results, scoring
from eval.harness.budget import BatchBudget
from eval.harness.datasets import Criterion, Task
from eval.harness.judges import JudgeRefused, JudgeResponseError
from eval.tests.bench_fixtures import BatchWatchdog
from eval.tests.provider_stub import DROP, JudgeApiStub

CHAT = "/chat"
JEV = "/systemone"
USAGE = {"prompt_tokens": 1000, "completion_tokens": 50, "prompt_tokens_details": {"cached_tokens": 400}}
NOUL_USAGE = {"input_tokens": 1500, "output_tokens": 20}
# The charge of one answer of the chat judge `gpt-5-nano`: 600 tokens at 0.05, 400 cached tokens at 0.005 and 50 output tokens at 0.40, for a million.
CHAT_CHARGE = 0.000052
# The charge of one answer of Jev: 1,500 input tokens at 0.042 for a million. The output is free.
JEV_CHARGE = 0.000063
REPORT = "# The toll of the bridge\n\nThe toll is $4 {on weekdays} and {{free}} on Sunday. [1]\n\n## Sources\n\n1. https://example.test/toll\n"


def draco_task() -> Task:
    criteria = (
        Criterion("d-0:0", "States the toll of the bridge.", 2.0, "factual-accuracy"),
        Criterion("d-0:1", "States that the toll is free.", -1.0, "factual-accuracy"),
    )
    return Task("draco", "d-0", 0, "What is the toll of the bridge?", criteria, {})


def rr_task() -> Task:
    criteria = (
        Criterion("r-0:0", "The report states the toll of the bridge.", 3.0, "Explicit Criteria"),
        Criterion("r-0:1", "The report cites its sources.", 0.5, "References & Citation Quality"),
    )
    return Task("researchrubrics", "r-0", 0, "Report on the toll of the bridge.", criteria, {})


def chat_answer(content, *, usage=USAGE, model="gpt-5-nano-2025-08-07"):
    message = {"role": "assistant", "content": content}
    if content is None:
        message = {"role": "assistant", "content": None, "refusal": "I cannot judge this report."}
    return 200, {"model": model, "choices": [{"index": 0, "message": message, "finish_reason": "stop"}], "usage": usage}


def noul_answer(probability, *, usage=NOUL_USAGE, model="jev-1.14.0"):
    return 200, {"model": model, "answers": {"met": {"type": "noul", "noul": probability}}, "usage": usage}


MET = '{"explanation": "The report states the toll.", "criterion_status": "MET"}'


class AdapterCase(unittest.TestCase):
    def setUp(self):
        BatchWatchdog().install(self)

    def judge(self, name: str, script: dict):
        """
        The judge `name` of the committed configuration, with its endpoint on a stand-in. The result is the judge, the
        stand-in and the seconds of each wait between two attempts.
        """
        stub = JudgeApiStub(script)
        self.addCleanup(stub.close)
        registry = self.registry_at(stub)
        waits = []
        judge = judges.judge_of(name, registry=registry, api_key="the-key-of-the-test", sleep=waits.append)
        return judge, stub, waits, registry

    def registry_at(self, stub) -> judges.Registry:
        registry = judges.Registry()
        registry.data = copy.deepcopy(registry.data)
        for entry in registry.data["judges"].values():
            entry["endpoint"] = stub.origin + (CHAT if entry["adapter"] == "chat" else JEV)
        return registry

    def error_of(self, judge, task, criterion, kind):
        with self.assertRaises(kind) as caught:
            judge.judge(task, criterion, REPORT)
        return caught.exception


class RenderTests(unittest.TestCase):
    def test_a_placeholder_is_a_member_and_two_braces_are_one_brace(self):
        self.assertEqual(judges.render("```json\n{{\"verdict\": \"{choice}\"}}\n```", choice="Satisfied"), '```json\n{"verdict": "Satisfied"}\n```')

    def test_the_text_of_a_member_is_not_a_template(self):
        # A report with braces changes nothing else, and it stays as it is.
        self.assertEqual(judges.render("{response} | {name}", response="{name} and {{name}}", name="x"), "{name} and {{name}} | x")

    def test_a_placeholder_without_a_member_and_a_lone_brace(self):
        with self.assertRaisesRegex(ValueError, "placeholder {criterion}"):
            judges.render("{criterion_type} {criterion}", criterion_type="positive")
        # A lone brace is a character of the prompt, as in the examples of JSON of the prompt of DRACO.
        self.assertEqual(judges.render('{\n"explanation": "Why."\n}'), '{\n"explanation": "Why."\n}')


class ChatJudgeTests(AdapterCase):
    def test_a_call_sends_the_prompts_of_the_draco_protocol_and_reads_the_verdict(self):
        judge, stub, waits, _ = self.judge("gpt-5-nano", {CHAT: [chat_answer(MET)]})
        task = draco_task()
        verdict = judge.judge(task, task.criteria[0], REPORT)
        self.assertEqual(
            verdict,
            grading.Verdict(True, CHAT_CHARGE, model="gpt-5-nano-2025-08-07", confidence=None, reasoning="The report states the toll.", tokens_used=1050),
        )
        self.assertEqual((len(stub.requests), waits), (1, []))
        method, path, headers, body = stub.requests[0]
        self.assertEqual((method, path, headers["Authorization"], headers["Content-Type"]), ("POST", CHAT, "Bearer the-key-of-the-test", "application/json"))
        self.assertEqual(sorted(body), ["max_completion_tokens", "messages", "model", "reasoning_effort", "response_format"])
        self.assertEqual((body["model"], body["reasoning_effort"], body["max_completion_tokens"]), ("gpt-5-nano", "minimal", 2048))
        schema = body["response_format"]
        self.assertEqual((schema["type"], schema["json_schema"]["strict"], sorted(schema["json_schema"]["schema"]["properties"])), ("json_schema", True, ["criterion_status", "explanation"]))
        system, user = (message["content"] for message in body["messages"])
        self.assertEqual([message["role"] for message in body["messages"]], ["system", "user"])
        # The system prompt is the one of the protocol of DRACO. The user prompt states the type of the criterion.
        self.assertTrue(system.startswith("You are evaluating a response for a given query against a single criterion."))
        self.assertTrue(system.endswith("Return only raw JSON starting with {, no back-ticks, no 'json' prefix."))
        self.assertEqual(user, f"<criterion_type>\npositive\n</criterion_type>\n\n<criterion>\nStates the toll of the bridge.\n</criterion>\n\n<query>\nWhat is the toll of the bridge?\n</query>\n\n<response>\n{REPORT}\n</response>")
        judge.judge(task, task.criteria[1], REPORT)
        self.assertIn("<criterion_type>\nnegative\n</criterion_type>", stub.bodies()[1]["messages"][1]["content"])

    def test_each_chat_judge_sends_the_generation_settings_that_its_configuration_pins(self):
        stub = JudgeApiStub({CHAT: [chat_answer(MET)]})
        self.addCleanup(stub.close)
        registry = self.registry_at(stub)
        chat = {name: entry for name, entry in registry["judges"].items() if entry["adapter"] == "chat"}
        for name in chat:
            judges.judge_of(name, registry=registry, api_key="the-key-of-the-test", sleep=lambda seconds: None).judge(draco_task(), draco_task().criteria[0], REPORT)
        # The judges come in the order of the configuration. The body has each setting of the generation that the
        # configuration states, and no other.
        self.assertEqual(
            [(body["model"], body["reasoning_effort"], body.get("temperature"), body["max_completion_tokens"]) for body in stub.bodies()],
            [("gpt-5-nano", "minimal", None, 2048), ("gpt-5.4-nano", "none", 0, 2048), ("gpt-5-mini", "minimal", None, 4096)],
        )
        self.assertEqual(list(chat), ["gpt-5-nano", "gpt-5.4-nano", "gpt-5-mini"])
        for body, entry in zip(stub.bodies(), chat.values()):
            self.assertEqual(sorted(body), sorted(["max_completion_tokens", "messages", "model", "response_format", *sorted(name for name in judges.GENERATION_SETTINGS if name in entry["settings"])]))

    def test_the_prompt_of_researchrubrics_is_the_official_one_with_the_criterion_and_the_weight(self):
        judge, stub, _, _ = self.judge("gpt-5-nano", {CHAT: [chat_answer('{"verdict": "Satisfied", "score": 1.0, "confidence": 0.9, "reasoning": "The toll is there.", "evidence_quotes": ["The toll is $4"], "missing_elements": []}')]})
        task = rr_task()
        verdict = judge.judge(task, task.criteria[0], REPORT)
        self.assertEqual((verdict.met, verdict.confidence, verdict.reasoning, verdict.known_usd), (True, 0.9, "The toll is there.", CHAT_CHARGE))
        system, user = (message["content"] for message in stub.bodies()[0]["messages"])
        self.assertTrue(system.startswith("You are an expert evaluator tasked with assessing whether a document satisfies specific rubric criteria."))
        # The document stays as it is, with its braces. The example of JSON has one brace.
        self.assertIn(f"## Document Content\n{REPORT}\n\n## Rubric Criterion to Evaluate", user)
        self.assertIn('**Title**: The report states the toll of the bridge.\n**Category**: Explicit Criteria\n**Weight**: 3\n', user)
        self.assertIn('```json\n{\n  "verdict": "[Not Satisfied/Satisfied]",', user)
        self.assertEqual(stub.bodies()[0]["response_format"]["json_schema"]["schema"]["properties"]["verdict"]["enum"], ["Not Satisfied", "Satisfied"])
        judge.judge(task, task.criteria[1], REPORT)
        self.assertIn("**Category**: References & Citation Quality\n**Weight**: 0.5\n", stub.bodies()[1]["messages"][1]["content"])

    def test_each_status_of_the_two_benchmarks_and_a_code_fence(self):
        # Each case states its confidence and its reasoning: outside 0 to 1 the confidence is absent, and an absent reasoning is `None`.
        cases = [
            ("draco", '{"explanation": "a", "criterion_status": "UNMET"}', False, (None, "a")),
            ("draco", '{"explanation": "a", "criterion_status": " met "}', True, (None, "a")),
            ("draco", '```json\n{"explanation": "No toll.", "criterion_status": "UNMET"}\n```', False, (None, "No toll.")),
            ("draco", '{"criterion_status": "UNMET"}', False, (None, None)),
            ("researchrubrics", '{"verdict": "Not Satisfied", "score": 0.0, "confidence": 0.8, "reasoning": "r", "evidence_quotes": [], "missing_elements": ["The toll"]}', False, (0.8, "r")),
            ("researchrubrics", '{"verdict": "satisfied", "confidence": 2}', True, (None, None)),
        ]
        for benchmark, content, met, judged in cases:
            with self.subTest(content=content):
                judge, _, _, _ = self.judge("gpt-5-nano", {CHAT: [chat_answer(content)]})
                task = draco_task() if benchmark == "draco" else rr_task()
                verdict = judge.judge(task, task.criteria[0], REPORT)
                self.assertEqual((verdict.met, verdict.known_usd), (met, CHAT_CHARGE))
                self.assertEqual((verdict.confidence, verdict.reasoning), judged)

    def test_a_response_that_is_not_a_verdict_is_an_error_after_the_attempts_and_never_a_verdict(self):
        bad = [
            None,
            "The report meets the criterion.",
            '{"explanation": "a", "criterion_status": "MAYBE"}',
            '{"explanation": "cut", "criterion_status": "ME',
            '["MET"]',
            '{"criterion_status": true, "explanation": "a"}',
        ]
        for content in bad:
            with self.subTest(content=content):
                judge, stub, waits, _ = self.judge("gpt-5-nano", {CHAT: [chat_answer(content)]})
                task = draco_task()
                error = self.error_of(judge, task, task.criteria[0], JudgeResponseError)
                self.assertIn("draco:d-0:0: the judge gpt-5-nano gave no verdict in 3 attempts. The answer is not a verdict:", str(error))
                # Each attempt is one request. The wait grows between two attempts. The charge of the three answers is known.
                self.assertEqual((len(stub.requests), waits, error.known_usd), (3, [2.0, 4.0], round(3 * CHAT_CHARGE, 6)))

    def test_a_refusal_of_the_model_is_not_a_verdict(self):
        judge, _, _, _ = self.judge("gpt-5-nano", {CHAT: [chat_answer(None)]})
        task = draco_task()
        error = self.error_of(judge, task, task.criteria[0], JudgeResponseError)
        self.assertIn("The model refused the request: I cannot judge this report.", str(error))

    def test_a_failure_that_a_new_attempt_can_change_makes_a_new_attempt(self):
        down = (503, {"error": {"message": "The engine is overloaded.", "type": "server_error"}})
        limited = (429, {"error": {"message": "Rate limit reached.", "type": "rate_limit_exceeded"}})
        for script, waits in (([down, chat_answer(MET)], [2.0]), ([limited, down, chat_answer(MET)], [2.0, 4.0])):
            with self.subTest(waits=waits):
                judge, stub, stated, _ = self.judge("gpt-5-nano", {CHAT: script})
                task = draco_task()
                self.assertEqual(judge.judge(task, task.criteria[0], REPORT).met, True)
                self.assertEqual((len(stub.requests), stated), (len(script), waits))
        judge, stub, _, _ = self.judge("gpt-5-nano", {CHAT: [down, (200, "not json"), down]})
        task = draco_task()
        error = self.error_of(judge, task, task.criteria[0], JudgeResponseError)
        self.assertIn("The provider answered HTTP 503: The engine is overloaded.", str(error))
        self.assertIsNone(error.known_usd)

    def test_a_refusal_of_the_provider_ends_the_call_at_once(self):
        refused = (400, {"error": {"message": "Unsupported parameter: temperature.", "type": "invalid_request_error"}})
        judge, stub, waits, _ = self.judge("gpt-5-nano", {CHAT: [refused]})
        task = draco_task()
        error = self.error_of(judge, task, task.criteria[0], JudgeRefused)
        self.assertEqual((str(error), error.known_usd, len(stub.requests), waits), ("draco:d-0:0: the provider answered HTTP 400: Unsupported parameter: temperature.", 0.0, 1, []))
        # The charge of the attempts before the refusal stays known, and a failure before it makes it unknown.
        judge, _, _, _ = self.judge("gpt-5-nano", {CHAT: [chat_answer("no verdict"), refused]})
        error = self.error_of(judge, draco_task(), draco_task().criteria[0], JudgeRefused)
        self.assertEqual(error.known_usd, CHAT_CHARGE)
        judge, _, _, _ = self.judge("gpt-5-nano", {CHAT: [(500, "down"), refused]})
        error = self.error_of(judge, draco_task(), draco_task().criteria[0], JudgeRefused)
        self.assertIsNone(error.known_usd)

    def test_no_answer_from_the_provider_is_a_new_attempt_and_then_an_error_with_an_unknown_charge(self):
        judge, stub, waits, _ = self.judge("gpt-5-nano", {CHAT: [DROP, chat_answer(MET)]})
        task = draco_task()
        self.assertTrue(judge.judge(task, task.criteria[0], REPORT).met)
        self.assertEqual((len(stub.requests), waits), (2, [2.0]))
        judge, stub, _, _ = self.judge("gpt-5-nano", {CHAT: [DROP]})
        error = self.error_of(judge, task, task.criteria[0], JudgeResponseError)
        self.assertIn("The provider gave no answer: RemoteDisconnected", str(error))
        self.assertEqual((error.known_usd, len(stub.requests)), (None, 3))

    def test_an_answer_without_a_count_of_tokens_leaves_the_charge_unknown(self):
        judge, _, _, _ = self.judge("gpt-5-nano", {CHAT: [chat_answer(MET, usage=None), chat_answer(MET, usage={"prompt_tokens": 1000})]})
        task = draco_task()
        self.assertEqual((judge.judge(task, task.criteria[0], REPORT).known_usd, judge.judge(task, task.criteria[0], REPORT).known_usd), (None, None))

    def test_the_cached_tokens_have_their_price_and_the_estimate_is_above_each_charge(self):
        judge, _, _, _ = self.judge("gpt-5-nano", {CHAT: [chat_answer(MET, usage={"prompt_tokens": 1000, "completion_tokens": 50})]})
        task = draco_task()
        # Without a count of the cached tokens, each input token has the full price.
        self.assertEqual(judge.judge(task, task.criteria[0], REPORT).known_usd, (1000 * 0.05 + 50 * 0.40) / 1_000_000)
        # The estimate is the limit of the input and of the output for the three attempts: 256,000 and 2,048 tokens.
        self.assertAlmostEqual(judge.estimate_usd(task, task.criteria[0]), 3 * (256_000 * 0.05 + 2048 * 0.40) / 1_000_000, places=10)
        self.assertGreater(judge.estimate_usd(task, task.criteria[0]), CHAT_CHARGE)

    def test_a_report_above_the_limit_of_the_judge_is_refused_before_any_request(self):
        judge, stub, _, registry = self.judge("gpt-5-nano", {CHAT: [chat_answer(MET)]})
        registry.data["judges"]["gpt-5-nano"]["context_tokens"]["request"] = 1000
        small = judges.judge_of("gpt-5-nano", registry=registry, api_key="the-key-of-the-test", sleep=lambda seconds: None)
        task = draco_task()
        error = self.error_of(small, task, task.criteria[0], JudgeRefused)
        self.assertEqual((error.known_usd, len(stub.requests)), (0.0, 0))
        self.assertIn("above the limit of 1000 tokens of gpt-5-nano", str(error))

    def test_the_threads_of_a_batch_share_one_judge(self):
        judge, stub, _, _ = self.judge("gpt-5-nano", {CHAT: [chat_answer(MET)]})
        task = draco_task()
        verdicts = []

        def call():
            verdicts.append(judge.judge(task, task.criteria[0], REPORT))

        threads = [threading.Thread(target=call) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(30)
        self.assertEqual([verdict.met for verdict in verdicts], [True] * 8)
        self.assertEqual(len(stub.requests), 8)


class JevJudgeTests(AdapterCase):
    def test_a_call_sends_one_noul_question_and_reads_its_probability(self):
        judge, stub, waits, _ = self.judge("jev-1.14", {JEV: [noul_answer(0.82)]})
        task = draco_task()
        verdict = judge.judge(task, task.criteria[1], REPORT)
        self.assertEqual(verdict, grading.Verdict(True, JEV_CHARGE, model="jev-1.14.0", confidence=0.82, reasoning="jev-1.14 states a probability of 0.8200 that the report meets the criterion. The threshold is 0.5.", tokens_used=1520))
        self.assertEqual((len(stub.requests), waits), (1, []))
        method, path, headers, body = stub.requests[0]
        self.assertEqual((method, path, headers["Authorization"]), ("POST", JEV, "Bearer the-key-of-the-test"))
        self.assertEqual(sorted(body), ["model", "questions", "state"])
        self.assertEqual(body["model"], "jev-1.14.0")
        self.assertEqual(body["state"], {"query": "What is the toll of the bridge?", "criterion_type": "negative", "criterion": "States that the toll is free.", "response": REPORT})
        question = body["questions"]["met"]
        self.assertEqual(sorted(question), ["criteria", "instructions", "type"])
        self.assertEqual(question["type"], "noul")
        self.assertIn("Is the criterion met?", question["instructions"])
        judge.judge(rr_task(), rr_task().criteria[0], REPORT)
        state = stub.bodies()[1]["state"]
        self.assertEqual(sorted(state), ["category", "criterion", "document"])
        self.assertEqual((state["document"], state["category"]), (REPORT, "Explicit Criteria"))
        self.assertIn("Is the criterion satisfied?", stub.bodies()[1]["questions"]["met"]["instructions"])

    def test_the_threshold_decides_the_verdict_and_the_confidence_is_the_probability_of_that_verdict(self):
        judge, _, _, _ = self.judge("jev-1.14", {JEV: [noul_answer(0.5), noul_answer(0.4999), noul_answer(0.0), noul_answer(1.0)]})
        task = draco_task()
        verdicts = [judge.judge(task, task.criteria[0], REPORT) for _ in range(4)]
        self.assertEqual([(verdict.met, verdict.confidence) for verdict in verdicts], [(True, 0.5), (False, 0.5001), (False, 1.0), (True, 1.0)])

    def test_an_answer_that_is_not_a_probability_is_an_error_after_the_attempts(self):
        for answer in (
            {"answers": {"met": {"type": "noul", "noul": "0.9"}}},
            {"answers": {"met": {"type": "noul", "noul": 1.5}}},
            {"answers": {"met": {"type": "noul", "noul": True}}},
            {"answers": {"met": {"type": "score", "score": 1}}},
            {"answers": {"other": {"type": "noul", "noul": 0.9}}},
            {"answers": "yes"},
        ):
            with self.subTest(answer=answer):
                judge, stub, _, _ = self.judge("jev-1.14", {JEV: [(200, {**answer, "usage": NOUL_USAGE})]})
                task = draco_task()
                error = self.error_of(judge, task, task.criteria[0], JudgeResponseError)
                self.assertIn("The answer is not a verdict:", str(error))
                self.assertEqual((len(stub.requests), error.known_usd), (3, round(3 * JEV_CHARGE, 6)))

    def test_the_estimate_is_above_each_charge_and_a_report_above_the_limit_is_refused(self):
        judge, stub, _, registry = self.judge("jev-1.14", {JEV: [noul_answer(0.9)]})
        task = draco_task()
        self.assertAlmostEqual(judge.estimate_usd(task, task.criteria[0]), 3 * 32_000 * 0.042 / 1_000_000, places=10)
        self.assertGreater(judge.estimate_usd(task, task.criteria[0]), JEV_CHARGE)
        registry.data["judges"]["jev-1.14"]["context_tokens"]["question"] = 500
        small = judges.judge_of("jev-1.14", registry=registry, api_key="the-key-of-the-test", sleep=lambda seconds: None)
        error = self.error_of(small, task, task.criteria[0], JudgeRefused)
        self.assertEqual((error.known_usd, len(stub.requests)), (0.0, 0))

    def test_the_estimate_of_the_tokens_of_jev(self):
        self.assertEqual(judges._tokens_of_jev("abcdefg"), 3)
        self.assertEqual(judges._tokens_of_jev("12"), 4)
        self.assertEqual(judges._tokens_of_jev("é→"), 4)
        self.assertEqual(judges._tokens_of_jev(""), 0)


class JudgeOfTests(unittest.TestCase):
    def test_the_key_comes_from_the_variable_that_the_configuration_names(self):
        stub = JudgeApiStub({CHAT: [chat_answer(MET)]})
        self.addCleanup(stub.close)
        registry = judges.Registry()
        registry.data = copy.deepcopy(registry.data)
        registry.data["judges"]["gpt-5-nano"]["endpoint"] = stub.origin + CHAT
        with mock.patch.dict(os.environ, {"OPENAI_API_KEY": ""}), self.assertRaisesRegex(ValueError, "needs its key in the environment variable OPENAI_API_KEY"):
            judges.judge_of("gpt-5-nano", registry=registry)
        self.assertEqual(stub.requests, [])
        with mock.patch.dict(os.environ, {"OPENAI_API_KEY": "from-the-environment"}):
            judge = judges.judge_of("gpt-5-nano", registry=registry, sleep=lambda seconds: None)
        self.assertEqual(judge.judge(draco_task(), draco_task().criteria[0], REPORT).met, True)
        self.assertEqual(stub.requests[0][2]["Authorization"], "Bearer from-the-environment")

    def test_an_unknown_judge_and_a_changed_prompt_file_are_errors_before_any_call(self):
        stub = JudgeApiStub({})
        self.addCleanup(stub.close)
        registry = judges.Registry()
        with self.assertRaisesRegex(ValueError, "has no judge 'gpt-5.2'. It has:"):
            judges.entry_of(registry, "gpt-5.2")
        root = Path(tempfile.mkdtemp(prefix="t043-judges-"))
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        shutil.copytree(judges.REGISTRY.parent / "prompts", root / "prompts")
        shutil.copy(judges.REGISTRY, root / "judges.json")
        (root / "prompts" / "draco-user.txt").write_text("<response>{response}</response>\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "prompts/draco-user.txt of the prompt draco-judge does not match the digest"):
            judges.Registry(root / "judges.json")


class GradingWithAdapterTests(AdapterCase):
    def setUp(self):
        super().setUp()
        self.root = Path(tempfile.mkdtemp(prefix="t043-grading-"))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.task = draco_task()
        self.entry = ("draco", {"publisher": "stub/bench", "revision": "r1", "file": "draco.jsonl", "sha256": "a" * 64}, self.task)
        report = self.root / "reports" / "draco" / "d-0.md"
        report.parent.mkdir(parents=True)
        report.write_text(REPORT, encoding="utf-8")

    def test_the_verdicts_of_an_adapter_state_the_digest_of_its_pinned_configuration(self):
        judge, _, _, registry = self.judge("gpt-5-nano", {CHAT: [chat_answer(MET), chat_answer('{"explanation": "No free toll.", "criterion_status": "UNMET"}')]})
        record = judges.record_of("gpt-5-nano", registry)
        self.assertEqual((judge.describe(), grading.judge_sha256(judge)), (record, record["judge_sha256"]))
        self.assertEqual(judge.configuration(), judges.configuration_of("gpt-5-nano", registry))
        results = [{"benchmark": "draco", "id": "d-0", "row": 0, "status": "completed", "reason": None, "detail": None, "resumed": False, "report": "reports/draco/d-0.md", "seconds": None, "spend": None, "grading": None}]
        budget = BatchBudget(1.0)
        graded = grading.grade_batch(judge, [self.entry], self.root, budget, results, stop=batch.Stopped())
        self.assertEqual(graded[0]["grading"], {"status": "graded", "reason": None, "detail": None, "criteria": 2, "judged": 2, "known_usd": round(2 * CHAT_CHARGE, 6), "unknown_usd": 0.0})
        stored = grading.stored_verdicts(self.root / "verdicts" / "draco" / "d-0.jsonl")
        self.assertEqual([(record_["met"], record_["judge"], record_["judge_sha256"], record_["rubric_sha256"]) for record_ in stored.values()], [(True, "gpt-5-nano", record["judge_sha256"], grading.rubric_sha256(self.entry)), (False, "gpt-5-nano", record["judge_sha256"], grading.rubric_sha256(self.entry))])
        # The record of a verdict states the key of neither the API nor any other secret.
        self.assertNotIn("the-key-of-the-test", (self.root / "verdicts" / "draco" / "d-0.jsonl").read_text(encoding="utf-8"))

    def test_no_verdict_after_the_attempts_ends_the_task_with_the_known_charge_of_the_answers(self):
        judge, _, _, _ = self.judge("gpt-5-nano", {CHAT: [chat_answer("no verdict")]})
        results = [{"benchmark": "draco", "id": "d-0", "row": 0, "status": "completed", "reason": None, "detail": None, "resumed": False, "report": "reports/draco/d-0.md", "seconds": None, "spend": None, "grading": None}]
        budget = BatchBudget(1.0)
        graded = grading.grade_batch(judge, [self.entry], self.root, budget, results, stop=batch.Stopped())
        self.assertEqual(graded[0]["grading"], {"status": "incomplete", "reason": "error", "detail": "JudgeResponseError: draco:d-0:0: the judge gpt-5-nano gave no verdict in 3 attempts. The answer is not a verdict: The answer states no JSON object.", "criteria": 2, "judged": 0, "known_usd": round(3 * CHAT_CHARGE, 6), "unknown_usd": 0.0})
        # No verdict is stored, so a later grading makes the call again.
        self.assertFalse((self.root / "verdicts").exists())
        self.assertEqual((budget.known_usd, budget.unknown_usd), (round(3 * CHAT_CHARGE, 6), 0.0))


class ConfigurationTests(unittest.TestCase):
    def setUp(self):
        self.registry = judges.Registry()

    def test_each_judge_has_its_prompts_for_the_two_benchmarks_and_its_adapter(self):
        for name, entry in self.registry["judges"].items():
            with self.subTest(judge=name):
                self.assertEqual((sorted(entry["prompts"]), entry["adapter"] in judges.ADAPTERS), (["draco", "researchrubrics"], True))
                record = judges.record_of(name, self.registry)
                # The key of the API is the name of a variable of the environment. The record does not state it.
                self.assertNotIn(entry["key_env"], json.dumps(record))
                self.assertEqual(record["family"], entry["family"])
                self.assertEqual(record["judge_sha256"], grading.configuration_sha256(name, judges.configuration_of(name, self.registry)))

    def test_the_digest_of_the_configuration_changes_with_all_that_can_change_a_verdict(self):
        base = judges.configuration_of("gpt-5-nano", self.registry)
        for member, value in (("model", "gpt-5-mini"), ("endpoint", "https://example.test/v1/chat/completions"), ("settings", {**base["settings"], "temperature": 0.5}), ("provider", "another")):
            with self.subTest(member=member):
                self.assertNotEqual(grading.configuration_sha256("gpt-5-nano", {**base, member: value}), grading.configuration_sha256("gpt-5-nano", base))
        prompts = copy.deepcopy(base["prompts"])
        prompts["draco"]["sha256"]["user"] = "0" * 64
        self.assertNotEqual(grading.configuration_sha256("gpt-5-nano", {**base, "prompts": prompts}), grading.configuration_sha256("gpt-5-nano", base))
        # A change of the attempts or of a price changes no verdict.
        self.assertNotIn("attempts", base)
        self.assertNotIn("prices", base)

    def test_the_family_of_a_model_label_and_the_gate_of_the_human_check(self):
        cases = {"qwen-3.8-27b": "qwen", "glm-5.1": "glm", "gpt-5.2": "gpt", "o3-mini": "gpt", "claude-opus-5-5": "claude", "gemini-3.1-pro-preview": "gemini", "jev-1.14.0": "typesafe-jev", "stub-writer": None}
        self.assertEqual({label: judges.family_of(label, self.registry) for label in cases}, cases)
        check = self.registry["human_check"]
        self.assertEqual(check["task"], "T045")
        if check["status"] == "passed":
            judges.check_use(self.registry, "gpt-5-nano", pilot=False)
        else:
            with self.assertRaisesRegex(ValueError, "waits for the human check of T045. Pass --pilot"):
                judges.check_use(self.registry, "gpt-5-nano", pilot=False)
        judges.check_use(self.registry, "gpt-5-nano", pilot=True)

    def test_the_configuration_pins_the_version_of_the_scoring(self):
        self.assertEqual(self.registry["scoring_version"], scoring.SCORING_VERSION)

    def test_the_selected_judges_exist_and_the_cross_family_judge_is_not_of_the_family_of_a_sota_writer(self):
        selected = self.registry["selected"]
        for member in ("routine", "cross_family"):
            self.assertIn(selected[member], self.registry["judges"], member)
        # The SOTA writer is a frontier model of GPT or of Claude (spec.md §5.3). The judge of a comparison with it is of another family.
        self.assertNotIn(self.registry["judges"][selected["cross_family"]]["family"], ("gpt", "claude"))

    def test_the_selected_judges_follow_the_rule_of_the_pilot(self):
        selected = self.registry["selected"]
        judges_of = selected["measured"]["judges"]
        # The report of the pilot states the measurements.
        self.assertTrue((judges.EVAL / selected["report"]).is_file())
        self.assertEqual(sorted(judges_of), sorted(self.registry["judges"]))
        # The routine judge has the highest mean agreement among the judges that cost at most five times the cheapest one.
        low_cost = 5 * min(judge["cost_usd"] for judge in judges_of.values())
        admissible = [name for name, judge in judges_of.items() if judge["cost_usd"] <= low_cost]
        self.assertEqual(selected["routine"], max(admissible, key=lambda name: judges_of[name]["mean_agreement"]))
        # The cross-family judge has the highest mean agreement among the judges of another family than GPT and Claude.
        other = [name for name in judges_of if self.registry["judges"][name]["family"] not in ("gpt", "claude")]
        self.assertEqual(selected["cross_family"], max(other, key=lambda name: judges_of[name]["mean_agreement"]))
        # The cross-family judge passes the check of `report` for a SOTA writer of GPT and for one of Claude. A judge of
        # the family of that writer does not pass.
        for label in ("gpt-5.2", "claude-opus-5-5"):
            side = {"writer_mode": "sota", "writer_label": label, "writer_family": judges.family_of(label, self.registry)}
            check = results.cross_family_of(judges.record_of(selected["cross_family"], self.registry), {"candidate": side}, allow_same_family=False)
            self.assertEqual((check["required"], check["ok"], check["judge_family"], check["sota_writer_families"]), (True, True, self.registry["judges"][selected["cross_family"]]["family"], {"candidate": side["writer_family"]}))
            for name, entry in self.registry["judges"].items():
                if entry["family"] == side["writer_family"]:
                    with self.subTest(writer=label, judge=name), self.assertRaisesRegex(ValueError, "A comparison with a SOTA writer needs a judge of another family"):
                        results.cross_family_of(judges.record_of(name, self.registry), {"candidate": side}, allow_same_family=False)

