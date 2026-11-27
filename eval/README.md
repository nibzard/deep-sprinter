# Evaluation Suite

Houses the HTTP benchmark runner, pinned task manifests (`eval/manifests/`), and scoring adapters reused from `nibzard/durable-researcher` (`spec.md` §13).

- **Offline / CI (`modegolden`):** 4 deterministic fixture tasks with zero paid API calls.
- **Development subset:** 12 fixed live tasks (8 DRACO + 4 ResearchRubrics).
- **Held-out release subset:** 20 held-out tasks (12 DRACO + 8 ResearchRubrics) graded with a pinned cross-family judge.
