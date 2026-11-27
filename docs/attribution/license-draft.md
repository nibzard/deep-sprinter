# Draft license text

Status: draft, not published. This repository has no root `LICENSE` file.
The operator owns the decision (task T003). Task T083 adds the final file.
Evidence: [learnings.md](../../learnings.md#upstream-licensing-and-attribution) and `/notes/deep-sprinter-licensing.md`, checked on 2026-11-27.

## Why the draft proposes the MIT license

- The specification requires a license decision before commercial reuse (spec.md §10.2 and §14).
- The upstream `README.md` names the MIT license. One license for Deep Sprinter and for adapted upstream code keeps the terms simple.
- The MIT license permits commercial redistribution. It requires only that the license travels with each copy.
- Apache-2.0 is the alternative. It adds an express patent grant and a defined `NOTICE` file.

This choice does not change the reuse limits in `learnings.md`. Upstream material that waits for task T003 stays out of this repository.

## Conditions before this text becomes the root `LICENSE` file

1. Task T003 records its decision.
2. The operator selects the license and names the copyright holder and the year.
3. Task T083 adds this file and the `NOTICE` file in one change.

## Draft text

Replace `[YEAR]` and `[COPYRIGHT HOLDER]`. Copy only the text in the block.

```text
MIT License

Copyright (c) [YEAR] [COPYRIGHT HOLDER]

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
