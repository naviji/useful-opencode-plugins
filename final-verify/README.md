# final-verify

> **Status: working on OpenCode `v2.6.7`**, tested against the real CLI with a scripted mock model and with a real DeepSeek model (`deepseek/deepseek-flash`). Default `mode` is `"manual"` because auto mode spends extra model calls; opt in with `mode: "auto"`.

A zero-dependency **OpenCode V2 server plugin** that adds an end-of-build verification contract and a bounded, fresh-context independent review loop for cheaper coding models (default target: DeepSeek).

## Inspiration and credits

Inspired by **[PathGuided/pi-modulator](https://github.com/PathGuided/pi-modulator)** (`@pathguided/modulator`, built by [PathGuided](https://pathguided.com)) and its accompanying research study, the **[Workhorses report](https://pathguided.com/reports/workhorses)**.

Why a separate, reduced plugin instead of Modulator itself:

- Modulator's OpenCode adapter (`src/adapters/opencode/plugin-v2.mjs` in that repo) currently disables all finish gates and `fresh-self-review` (it only uses `tell`, `change_output`, and `refuse_call`).
- This plugin keeps **only** the end-of-build slice of Modulator's loop — finish gate + isolated fresh-context review + bounded repair — and deliberately skips Modulator's rule engine, `.modulator/pack.json` packs, pre-edit Requirements-to-Test Matrix, and workflow skills.
- Design choices were informed by the Workhorses findings: fresh-context review with a pre-assembled spec/diff packet and a fixed JSON verdict outperformed heavier profiles in their review-swap experiments, and a large share of fixed bugs had already passed the builder's own local tests (so "tests passed" alone is a weak stop signal). Treating a review pass as **silent** (zero extra builder model calls) is meant to limit the token/cost multiplier of review-and-repair loops.

## What it does

Per user-prompt cycle on a **top-level session** (never subagent child sessions or its own reviewer sessions):

1. **Baseline + evidence tracking** (`session.hook("prompt")`, `tool.hook("execute.after")`):
   - Snapshots the git working tree (tracked diff + untracked file hashes) when the prompt starts, so dirt left over from earlier turns does not trigger review.
   - Tracks file edits (`editSeq`), shell/check commands and exit codes, and conversation task history (in memory only — no extra model calls).
2. **Auto activation filter** (`session.hook("experimental.idle")`, `mode: "auto"` only):
   - Model must match `models` (default `["deepseek"]`, matched against `providerID/id` via substring, `*` glob, or `/regex/`).
   - Only runs if **code files** changed *during this prompt* (markdown, lockfiles, images, `.gitignore`, etc. are ignored). Pure Q&A or docs-only turns add **zero** extra model calls.
3. **Mechanical finish contract** (at most `maxContractRefusals`, default 1, per prompt, before review):
   - Refuses completion with one synthetic message (`ctx.session.synthetic`, which wakes the builder in the same session) if:
     - No test / typecheck / lint / build command ran and **passed** after the latest edit. (The message tells the builder to respect a user who said not to run commands.)
     - A check command that passed earlier in the cycle is now failing (pass→fail regression).
     - Diff hygiene issues: added `<<<<<<<` / `>>>>>>>` conflict markers, focused `.only` / `fdescribe` / `fit(` tests, or untracked `.orig` / `.rej` / `.bak` files.
4. **One fresh-context review** (at most 1 per prompt cycle):
   - Creates a **standalone** session (`ctx.session.create` with **no `parentID`**, `agent: "final-verify-reviewer"`) so finishing it never emits a `<background-result kind="subagent">` notification or wakes the builder as a subagent would.
   - Is read-only: only `read`, `grep`, `glob` and `shell` are available, and `shell` runs in a disposable copy of the repository (see [Reviewer isolation](#reviewer-isolation)).
   - Uses the builder's model by default, or `reviewModel` if configured. Runs up to `reviewerSteps` (default 40) steps with a `reviewTimeoutMs` timeout (default 300s), plus one cheap retry if the first reply is not valid JSON.
   - Receives a pre-assembled packet: task prompts from this session, builder's last summary, diff, untracked file contents, check-run summary, mechanical problems, and suggested `package.json` check scripts.
   - Must reply with a JSON verdict (`pass` or `needs-fix`, plus `summary`, `findings`, `limitations`).
5. **Bounded outcome:**
   - **`pass` in auto mode:** completely silent — builder stays finished, zero extra builder model calls.
   - **`needs-fix`:** if `repairCount < maxRepairs` (default 1), injects one `repair` synthetic message with the findings, evidence, and spec quotes; the builder fixes (or rejects with evidence) and runs checks. **No re-review after repair** — when the repair turn finishes, the loop stops for good.
   - **Reviewer/model/infrastructure error:** fails open (logs `[final-verify] ... skipped` and lets the builder finish rather than trapping the session).
   - User interruption (`session.execution.interrupted` / `failed`) cancels the active review token and interrupts reviewer sessions.
6. **Manual `/verify` command** (registered via `ctx.command.transform`, works for any model and in `manual` / `off` modes):
   - `/verify [optional focus text]` reviews current uncommitted changes immediately (skips mechanical nagging).
   - On `pass` or `needs-fix` (up to 1 repair by default), wakes the builder once via synthetic message to acknowledge/act. Also registered an agent `final-verify-reviewer` (`hidden: true`, `mode: "all"`).

## Example: what the agent sees

The plugin does not change the agent's system prompt or tools. In auto mode the agent hears nothing until it tries to finish, and then gets at most two extra messages per prompt (with default options). Messages below are shortened.

**1. You type a prompt.**

> Make `paginate()` in src/page.js 1-based.

The agent edits the file and says "Done." It has run no tests.

**2. The plugin sends it back.** No model is used to decide this.

> [final-verify: pre-finish check] Your turn is about to end, but deterministic checks found unresolved verification gaps:
> - Source files changed, but no test, typecheck, lint, or build command ran after your latest edit.
>
> Files changed: src/page.js
>
> Do this now, then finish: run `npm test`, read your actual patch, end with a short report...

The agent runs the tests, they pass, and it reports back. Had it already run passing tests in step 1, it would not see this message.

**3. A separate reviewer runs. The agent does not see this.** The reviewer starts a fresh session with a packet like this:

> WHAT THE USER ASKED FOR: "Make paginate() 1-based"\
> BUILDER'S REPORT (UNVERIFIED): "..."\
> CHECK RUNS: [PASSED; after latest edit] npm test\
> TRACKED DIFF: ...

It reads the code, runs probes in a temporary copy, and replies with JSON:

```json
{"verdict": "needs-fix", "findings": [{"file": "src/list.js", "title": "firstPage() still passes page 0"}]}
```

**4. The agent gets the findings.**

> [final-verify: independent review — needs-fix] A fresh-context, read-only reviewer inspected your changes and reported blocking issues.
>
> F1 (HIGH) src/list.js:2: firstPage() still passes page 0, so it now returns []. Fix: pass 1.

It fixes `list.js`, or rejects the finding with evidence, reruns the checks and finishes. There is no second review.

**Variations**

- **The reviewer says `pass`:** step 4 does not happen, and the agent never knows it was reviewed.
- **`/verify`:** step 2 is skipped, and the agent always hears the result, including a pass, so it can tell you.
- **In the TUI:** you see the agent continue after it seemed finished, or a pause while the review runs.

## Reviewer isolation

- **Permissions:** deny-all, then `read`/`grep`/`glob`/`shell`. Session rules are evaluated last, so global `allow *` rules cannot re-enable editing. An `execute.before` hook rejects any other tool as a second layer.
- **Shell:** commands run in a temporary clone with the current tracked and untracked files. The hook rewrites the working directory and absolute mentions of the repository path. The clone has its own index and refs and no remote, and is deleted after the review or when OpenCode quits. If it cannot be created, the reviewer gets no shell.
- **Left out of the copy:** ignored files (including `.env`), any untracked dotenv file, and submodule contents. Ignored `node_modules`, `.venv`, `venv` and `vendor` directories are symlinked so tests can run.
- **This is not a security sandbox.** Reviewer commands run as your user. A command that writes through a dependency symlink, or builds a path to the real repository indirectly, is not stopped.

## Installation (OpenCode V2)

Requires Node `>= 22.19.0`, `git` (the plugin diffs a git repo), and OpenCode V2 (developed and tested on **OpenCode `v2.6.7`**). No `npm install` needed — runtime uses Node built-ins only.

### Option A: clone this repo and point `plugins` at the folder

```jsonc
// opencode.jsonc (project) or ~/.config/opencode/opencode.jsonc (global)
{
  "plugins": [
    {
      "package": "/absolute/path/to/useful-opencode-plugins/final-verify",
      "options": {
        "mode": "manual"
      }
    }
  ]
}
```

For V2 object entries, `package` is the directory path (or package name) and `options` is passed to the plugin as `ctx.options`. A plain string entry (`"plugins": ["/abs/path/to/final-verify"]`) also loads it with default options. Relative paths starting with `./` or `../` resolve relative to the config file's directory.

### Option B: auto-discovery directory

Put the folder (or a symlink to it) at `~/.config/opencode/plugins/final-verify/`. OpenCode auto-discovers subdirectories of `~/.config/opencode/plugins/`.

**Caveats from OpenCode V2's loader (`plugin/source-directory.ts` + `plugin/supervisor.ts`):**
- Do **not** also list the same plugin from a *different* path string while it sits in `~/.config/opencode/plugins/` — OpenCode deduplicates `packages` by exact target path, and two different target paths producing plugin `id: "final-verify"` cause a `Duplicate plugin ID: final-verify` load failure.
- To pass `options` to a copy in `~/.config/opencode/plugins/final-verify/` via **global** config, use `"plugins": [{ "package": "./plugins/final-verify", "options": { "mode": "auto" } }]` in `~/.config/opencode/opencode.jsonc` — `./plugins/final-verify` resolves to the exact same absolute target path as auto-discovery, so the explicit entry replaces the `{}`-options auto-discovered one.

### Options (`ctx.options`)

| Option | Default | Description |
| --- | --- | --- |
| `mode` | `"manual"` | `"auto"` (mechanical + review loop on matching models), `"manual"` (no auto idle loop; `/verify` works and baseline/evidence hooks still track), `"off"` (only `/verify`, without baseline or evidence tracking). Also `FINAL_VERIFY_MODE` env var. |
| `models` | `["deepseek"]` | Patterns matched against lowercase `providerID/id` for auto mode (substring, `*` glob, `/regex/flags`, or `"*"`). Also `FINAL_VERIFY_MODELS` (comma-separated). |
| `maxContractRefusals` | `1` | Max mechanical finish refusals per prompt cycle. |
| `minChangedLines` | `0` (off) | Auto mode skips the review when fewer code lines changed (added + deleted). The check for passing tests still applies, and `/verify` ignores this. Lines are counted against the session's starting commit, so earlier uncommitted edits in the same files count too. |
| `maxRepairs` | `1` | Max builder repair turns per prompt cycle. There is never a re-review after repair. |
| `reviewModel` | `null` (builder's model) | `"provider/model"` override for the reviewer. Also `FINAL_VERIFY_REVIEW_MODEL`. |
| `reviewTimeoutMs` | `300000` | Reviewer run timeout in ms. Also `FINAL_VERIFY_REVIEW_TIMEOUT_MS`. |
| `retryTimeoutMs` | `90000` | Timeout for the one verdict-format retry. |
| `reviewerSteps` | `40` | Reviewer agent max steps. |
| `maxDiffChars` | `160000` | Diff character budget in review packet. |
| `maxFileChars` | `24000` | Per-untracked-file character budget in review packet. |
| `maxUntrackedTotalChars` | `80000` | Total untracked-content character budget. |
| `ignoredExtensions` / `ignoredBasenames` | docs, lockfiles, assets | Files excluded from "code changed" detection (full replacement if passed). |

## Verification status (measured on OpenCode `v2.6.7`)

```sh
npm test                 # 33 unit tests
npm run test:live-mock   # 3 tests on the real opencode binary with a local mock model ($0)
```

Live mock tests isolate `HOME`, `XDG_*`, `OPENCODE_DB` and `OPENCODE_CONFIG`, and cover: refusal → review → one repair → stop, with reviewer `write` and shell writes kept out of the repository; silent auto `pass`; Q&A with no review; and `/verify` through `opencode serve`.

Manual runs on `deepseek/deepseek-flash`, one run per scenario unless noted:

| Scenario | Result |
| --- | --- |
| Implement a duration parser/formatter (auto) | 1 refusal, 1 review (`needs-fix`), 1 repair, no re-review, exit 0, 102 s |
| Fix pagination, "do not run anything" (auto, 2 runs) | Both times the reviewer found a caller broken by the fix and the repair corrected it. In the first run the refusal made the builder run commands anyway; the prompts were changed and the second run respected the instruction |
| Q&A and docs-only edit (auto) | 0 reviewer sessions, 0 injected messages |
| `/verify` over HTTP, `mode: "off"`, session in a subdirectory | Reviewed and repaired |
| `/verify` in the interactive TUI, `mode: "manual"` | Autocompletes, reviews and repairs; quitting mid-review removes the copy |

Not tested: `opencode-go/*` models (the available key had expired), Linux, Windows, and large repositories.

## Known limits

- `experimental.idle` is an experimental OpenCode hook and may change between versions.
- Auto mode needs a git repository. Outside git, or on a clean tree, `/verify` just tells the user there is nothing to review.
- Budgets and baselines live in memory; a server restart resets them.
- Git snapshots run synchronously at each prompt and before each review, which may be noticeable in very large repositories.
- A passing check command counts even if it ran zero tests (for example `npm test` in a project without any).

## Pitfalls when testing by hand

- With `XDG_CONFIG_HOME`, the config must be at `$XDG_CONFIG_HOME/opencode/opencode.json`. If OpenCode finds no provider config it can silently use a built-in model, so check the model recorded on assistant messages.
- The parent directory of `OPENCODE_DB` must already exist.
- OpenCode appends global permission rules to an agent's `permissions` array **in place**. Never assign a shared array in `ctx.agent.transform`; that is how reviewer sessions once ended up with `allow *`.
