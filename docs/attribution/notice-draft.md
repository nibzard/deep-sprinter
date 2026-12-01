# Draft attribution notice

Status: draft, not published. This text becomes the root `NOTICE` file only in task T083.
The content depends on the decision in task T003.
Evidence: [learnings.md](../../learnings.md#upstream-licensing-and-attribution) and `/notes/deep-sprinter-licensing.md`, checked on 2026-11-27.

## How to use this draft

1. Select Part 1 or Part 2. Part 1 applies when the upstream maintainer confirms the license in writing or adds a license file. Part 2 applies when the operator decides to rely on the declaration in the upstream `README.md`.
2. Keep Part 3. It applies in both cases.
3. Add Part 4 only if task T003 permits the copying of stored upstream outputs.
4. Replace each `[PLACEHOLDER]`. Delete each unused part and each unused list item.
5. Remove all headings and notes of this draft. Keep only the notice text.

## Part 1, variant A: upstream confirmed its license

> This product includes or adapts material from Durable Researcher.
> Source: https://github.com/steel-experiments/durable-researcher
> Baseline fork: https://github.com/nibzard/durable-researcher
> Revision: `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840`
> Copyright: [COPYRIGHT LINE, EXACTLY AS THE UPSTREAM LICENSE FILE STATES IT]
> License: [LICENSE NAME, EXACTLY AS THE UPSTREAM LICENSE FILE STATES IT]
> Confirmation: [LINK TO THE UPSTREAM ISSUE, PULL REQUEST, COMMIT OR MESSAGE, WITH ITS DATE]
>
> Adapted material:
>
> - [UPSTREAM PATH, LOCAL PATH, KIND OF CHANGE]
>
> The upstream license text follows.
>
> [FULL UPSTREAM LICENSE TEXT, WITHOUT CHANGES]

## Part 2, variant B: the operator relies on the README declaration

> This product includes or adapts material from Durable Researcher.
> Source: https://github.com/steel-experiments/durable-researcher
> Baseline fork: https://github.com/nibzard/durable-researcher
> Revision: `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840`
> The `README.md` of that revision states the word "MIT" below the heading "License". That repository has no license file and names no copyright holder.
> [ORGANIZATION] distributes the adapted material under the terms of the MIT license on the basis of that statement. [ORGANIZATION] recorded this decision on [DATE] in [LINK TO THE DECISION RECORD].
>
> Adapted material:
>
> - [UPSTREAM PATH, LOCAL PATH, KIND OF CHANGE]
>
> The terms of the MIT license are in the section "MIT license text".

## Part 3: datasets

> The following datasets are licensed under the MIT license.
>
> DRACO benchmark tasks and rubrics
> Copyright 2026 Perplexity AI, Inc.
> Source: https://huggingface.co/datasets/perplexity-ai/draco at revision `ce076749809027649ebd331bcb70f42bf720d387`
> License file: https://huggingface.co/datasets/perplexity-ai/draco/blob/ce076749809027649ebd331bcb70f42bf720d387/LICENSE
> Paper: https://arxiv.org/abs/2602.11685
>
> ResearchRubrics prompts and rubrics
> Copyright (c) 2025 [Authors/Institution]
> Source: https://huggingface.co/datasets/ScaleAI/researchrubrics at revision `85de3115053d1453ed612caacf4a405edc1ad756`
> License file: https://github.com/scaleapi/researchrubrics/blob/2dc80e2d4c38ddd80439517c259d93c6954b193f/LICENSE
> Paper: https://arxiv.org/abs/2511.07685
>
> The copyright line of ResearchRubrics is a placeholder in the upstream license file. It appears here as published.

Note for the publisher of the notice: keep each dataset only if `eval/` still uses it when task T083 runs.

## Part 4: stored upstream outputs

Add this part only with the written confirmation of task T003.

> Stored evaluation outputs from Durable Researcher at revision `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840`:
>
> - [FOLDER, FILE COUNT, CONTENT, LOCATION IN THIS REPOSITORY]

Known counts at that revision:

- 208 verdict files under `eval/results/`.
- 211 Markdown reports and 5 usage sidecars under `eval/responses*`.
- 4 `modegolden` tasks under `eval/data/modegolden/`.

State after task T030 (2026-12-01): this repository holds none of these files. The evaluation harness in `eval/` is independent code that follows the behavior descriptions in `docs/upstream-inventory.md` section 7, so it has no adapted upstream file to list. The harness reads the stored outputs in the upstream checkout at the pinned revision. It keeps the two dataset files in a cache outside the repository, and the manifests in `eval/manifests/` state their revisions and digests. Part 4 needs an entry only when a later task copies a stored output into the repository.

## MIT license text

Use this text for Part 2 and for Part 3. In Part 1, keep the upstream text separate if it differs.
The text has no copyright line here. Each component states its copyright line above, as the license requires.

```text
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Proposed statement for `README.md`

Task T083 replaces the pending notice in `README.md` with one of these statements.
The statements assume the MIT license of `license-draft.md`. Change the license name if the operator selects another license.

Variant A:

> Deep Sprinter is available under the MIT license. It adapts material from [Durable Researcher](https://github.com/steel-experiments/durable-researcher). Its maintainer confirmed the MIT license on [DATE] in [LINK]. The `NOTICE` file has the attribution and the licenses of the DRACO and ResearchRubrics datasets.

Variant B:

> Deep Sprinter is available under the MIT license. It adapts material from [Durable Researcher](https://github.com/steel-experiments/durable-researcher). The `README.md` of that repository declares the MIT license. The `NOTICE` file has the attribution and the licenses of the DRACO and ResearchRubrics datasets.

## Checklist for task T083

- [ ] The decision of task T003 is recorded, and the notice uses the matching variant.
- [ ] Each copied or adapted upstream file is listed with its revision.
- [ ] Each reused dataset lists its revision, checksum and license.
- [ ] No material that `learnings.md` marks as waiting is included without the confirmation of task T003.
- [ ] The statement in `README.md` matches the variant of the notice.
