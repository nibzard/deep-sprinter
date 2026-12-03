# Licenses of the judge prompts

The files in this directory are the prompts of the judges of `eval/judges.json`. Three files are
verbatim copies. Their licenses follow. `docs/attribution/notice-draft.md` is the draft of the
notice of the product.

## DRACO system prompt

File: `draco-system.txt`. Change: none.

- Source: `DEFAULT_SYSTEM_PROMPT` in
  <https://github.com/paper-instruments/rubric/blob/eb0755a1c4682cd20c490550bd6260ccea8bafe0/src/rubric/autograders/per_criterion_grader.py>.
  The repository moved from `The-LLM-Data-Company/rubric`, which the DRACO paper names as its
  open-source protocol.
- Copyright: (c) 2025 The LLM Data Company
- License: MIT
- Read on 2026-12-02 (T043).

`draco-user.txt` is a template of Deep Sprinter. It has the fields of the user prompt of the same
function (`criterion_type`, `criterion`, `query` and `response`).

## ResearchRubrics prompts

Files: `researchrubrics-system.txt` and `researchrubrics-user.txt`. Change: none. The files have
the SHA-256 digests `54da8e4fbb55c0c32cd05cf8e929cb2105c4651b56c186183778102af5248d70` and
`3fcf71b58d8a6afb4b5cf806b8a89eb6cfc209ecb7de7fd33c2adf027e31c5a7`.

- Source: <https://github.com/scaleapi/researchrubrics/tree/2dc80e2d4c38ddd80439517c259d93c6954b193f/src/prompts>.
- Copyright: (c) 2025 [Authors/Institution]. The copyright line is a placeholder in the license
  file of the source. It appears here as published.
- License: MIT
- Read on 2026-12-02 (T043).

## MIT license text

The two sources have this text, each with its copyright line above.

```text
MIT License

Copyright (c) <the copyright line above>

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

## Files of Deep Sprinter

The response schemas (`draco-schema.json`, `researchrubrics-schema.json`) and the questions of Jev
(`draco-noul-v1.json`, `researchrubrics-noul-v1.json`) are new text of T043. The questions of Jev
state the rules of the two official prompts above in the form of a question with two outcomes.
