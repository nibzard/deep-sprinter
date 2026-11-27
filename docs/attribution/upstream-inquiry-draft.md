# Draft inquiry to the upstream maintainer

Status: draft, not sent. The operator sends it (task T003).
A worker cannot send it, because the channel and the sender identity are decisions of the operator.
Evidence: [learnings.md](../../learnings.md#upstream-licensing-and-attribution) and `/notes/deep-sprinter-licensing.md`, checked on 2026-11-27.

## Channel

1. Recommended: a new issue on `steel-experiments/durable-researcher`. Issues are enabled there.
2. Not available: an issue on `nibzard/durable-researcher`. The fork has issues disabled.
3. Second step: a pull request on the source repository that adds the `LICENSE` file. Do this only after the maintainer confirms the copyright line.

## Steps before sending

1. Recheck the facts below on the day of sending. The maintainer can add a license file at any time.
2. Replace each `[PLACEHOLDER]`.
3. Remove each question that the operator does not want to ask.
4. Record the answer, or a link to it, on task T003.

## Facts that the inquiry uses

Checked on 2026-11-27 at revision `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840`:

- The `README.md` ends with the heading `## License` and the word `MIT`.
- No `LICENSE`, `COPYING` or `NOTICE` file exists.
- The `package.json` has no `license` field. GitHub shows no license for both repositories.
- No copyright holder is named.
- The source repository belongs to the `steel-experiments` organization. GitHub user `nibzard` is the only contributor.
- No issue or pull request discusses the license.

## Draft text

**Channel:** new issue on `steel-experiments/durable-researcher`

**Subject:** License status of durable-researcher at revision 6b5c912

> Hello [MAINTAINER NAME],
>
> My name is [NAME], and I do [ROLE] at [ORGANIZATION]. We are building [ONE SENTENCE ABOUT THE PROJECT AND ABOUT THE PARTS THAT YOU PLAN TO REUSE].
>
> We use your repository as a design baseline, and we want to adapt some of its parts. Before we copy or adapt anything, we want to do it with your agreement.
>
> At revision `6b5c912c19b5e6ed2f15a8d6e8ff840ac1451840`, the `README.md` ends with the heading "License" and the word "MIT". The repository has no `LICENSE` file, and we did not find a copyright holder. We have four questions:
>
> 1. Is the whole repository under the MIT license, as the `README.md` says?
> 2. Who holds the copyright: you, or Steel Labs as the owner of the `steel-experiments` organization? Can you add a `LICENSE` file with the full MIT text and the copyright line? We can open a pull request for that if it helps you.
> 3. Does the license cover the parts that we plan to reuse? These parts are the code in `src/`, the prompts in `prompts/`, the tests and the Python evaluator in `eval/`. They also include the stored reports and verdict files in `eval/responses*` and `eval/results/`.
> 4. May we use adapted code in a commercial product? Which attribution do you want us to show?
>
> [OPTIONAL FIFTH QUESTION: The verdict files contain reasoning text from Gemini, Claude and GLM judges. Do you know of a restriction on the reuse of that text?]
>
> Until we have your answer, we use the repository as a read-only reference, and we copy nothing from it. A reply in this issue is sufficient for our records.
>
> Thank you for your time.
>
> [NAME]
> [CONTACT]
