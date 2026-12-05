# Third-party notices

DraftTrace's own source is under the MIT License ([LICENSE](LICENSE)). It
depends on third-party packages that are installed from npm (and, for the code
runner, downloaded from the Pyodide CDN at build time). None of their source is
copied into this repository (the one case of ported code is described under
"Ported code" below). Each keeps its own license; the three lockfiles
(`package-lock.json`, `ide/package-lock.json`, `runner/package-lock.json`)
record the license each package declares.

Most dependencies declare MIT, ISC, BSD or Apache-2.0. The runtime dependencies
below declare something else. A build of DraftTrace (`npm run build`, the Docker
image) bundles or serves them, so anyone distributing a build should read their
terms. This list was made from the lockfiles on 2026-12-05 and is a pointer, not
legal advice.

| Package | Version | Declared license | Where it comes from |
|---|---|---|---|
| `jschardet` | 3.1.4 | LGPL-2.1+ | `ide/`: a dependency of `@codingame/monaco-vscode-api` (the coding workspace) |
| `dompurify` | 3.4.17 | MPL-2.0 OR Apache-2.0 | `ide/`: a dependency of `@codingame/monaco-vscode-api` |
| `pyodide` | 314.0.8 | MPL-2.0 | `runner/`: the Python runtime of the in-browser code runner |
| `jszip` | 3.10.1 | MIT OR GPL-3.0-or-later | root: a dependency of `docx` (document export) |
| `pako` | 1.0.11 | MIT AND Zlib | root: a dependency of `jszip` |

The code runner's build (`runner/build.mjs`) also downloads the Python package
wheels named in `runner/runner.config.json` (currently `numpy`, with its
dependencies) from the Pyodide CDN and checks them against `pyodide-lock.json`.
Those packages carry their own licenses (NumPy: BSD-3-Clause) and are not part
of this repository.

## The coding workspace and the code runner

The coding workspace (`ide/`) is built on Code - OSS, the open-source core of
Visual Studio Code (Microsoft Corporation, MIT), as packaged for the browser by
CodinGame in the `@codingame/monaco-vscode-*` packages (39 packages at version
39.0.4 in `ide/package-lock.json`, each declaring MIT; `monaco-editor` and
`vscode` in that lockfile are aliases of two of them). A build of `ide/`
contains that code. Its other bundled runtime dependencies include `@xterm/*`,
`@vscode/diff`, `@vscode/iconv-lite-umd`, `katex`, `marked` and `opentype.js`
(MIT), `lru-cache` (BlueOak-1.0.0), and `dompurify` and `jschardet` (in the
table above).

The code runner (`runner/`) bundles `sucrase` (MIT) with its dependencies,
including `ts-interface-checker` (Apache-2.0), and ships the Pyodide runtime
(MPL-2.0), which contains CPython and its standard library (PSF License).

**Notices in built bundles.** `runner/build.mjs` builds with esbuild's
`legalComments: 'none'`, so `runner/dist/worker-*.js` carry no license comments
and the build writes no notices file. The licenses above require their notices
to travel with copies. Anyone who distributes a build (including serving it from
a public site) should ship this file and the upstream license texts alongside
it, or change that setting; this was noted on 2026-12-05 and not changed, because
the runner's files are pinned by hash in its manifest and tests. Whether
`ide/dist` keeps every upstream notice was not audited.

Development-only dependencies under other licenses (for example `lightningcss`,
MPL-2.0, in `ide/`) are used to build and are not listed here.

The application's pages load the Inter and Source Serif Pro fonts from Google Fonts
at run time; no font files are in this repository.

## Ported code

`scripts/sim/models.ts` (the typing simulators used by the evaluation harness,
not by the application) contains TypeScript ports of the keystroke models of
three open-source projects, each MIT-licensed according to that file's header:
Lax3n/HumanTyping (`markovTyper`, including constants from its `config.py`),
Shawn-Falconbury/human-typer (`personalityTyper`) and djeada/Type-Simulator
(`PROFILE_PRESETS`). Their copyright notices, as required by the MIT License:

- HumanTyping: Copyright (c) 2025 HumanTyping Contributors
- human-typer: Copyright (c) 2026 Shawn Falconbury
- Type-Simulator: Copyright (c) 2024 Adam Djellouli

Each is distributed under the following permission notice:

```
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

## Data

No third-party dataset is redistributed in this repository.

The 30 benchmark recipes in `benchmark/recipes/` were written by a language
model, including the passages they present as pasted from the web or from
papers. Some of those passages follow public pages closely. One was checked and
found: the first uncited passage of `benchmark/recipes/llm-likely_copied-4.json`
opens with a sentence taken almost word for word from "What is a carbon price
and why do we need one?", Grantham Research Institute on Climate Change and the
Environment, London School of Economics, 2019
(<https://www.lse.ac.uk/granthaminstitute/explainers/what-is-a-carbon-price-and-why-do-we-need-one/>).
The other recipes were not checked one by one, and the sources they name were
not verified to exist or to say what the recipe attributes to them.

The thresholds of the experimental typing-rhythm indicators
(`src/lib/typeDetection.ts`, `src/lib/automationPatterns.ts`) were calibrated
and evaluated in part against KUPA-KEYS (Velentzas et al., 2024;
<https://huggingface.co/datasets/ALTACambridge/KUPA-KEYS>), which is licensed
CC BY-NC-SA 4.0. The scripts that read it (`scripts/audit/extract-kupa-timing.py`,
`scripts/sim/kupa.ts`, `scripts/eval/detectors.ts`,
`scripts/research/copy_composition_baseline.py`) expect a local copy that you
obtain yourself under that license; `scripts/sim/data/` is git-ignored.
`benchmark/detector-eval.md` reports aggregate counts over it and contains no
dataset rows.
