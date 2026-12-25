# final-verify

> **Status: work in progress — partially working, NOT yet verified on a real model.**
> Unit tests pass (24/24), and the full loop runs end-to-end against the real OpenCode CLI on a scripted mock model. However, **reviewer read-only permissions currently fail to block `write`**, and **the plugin has never been run end-to-end on a real DeepSeek model**. Do not enable `mode: "auto"` or run `/verify` on a repository where an unwanted reviewer edit would hurt. Default `mode` is therefore `"manual"`.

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
     - No test / typecheck / lint / build command ran and **passed** after the latest edit.
     - A check command that passed earlier in the cycle is now failing (pass→fail regression).
     - Diff hygiene issues: added `<<<<<<<` / `>>>>>>>` conflict markers, focused `.only` / `fdescribe` / `fit(` tests, or untracked `.orig` / `.rej` / `.bak` files.
4. **One fresh-context review** (at most 1 per prompt cycle):
   - Creates a **standalone** session (`ctx.session.create` with **no `parentID`**, `agent: "final-verify-reviewer"`) so finishing it never emits a `<background-result kind="subagent">` notification or wakes the builder as a subagent would.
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
| `mode` | `"manual"` | `"auto"` (mechanical + review loop on matching models), `"manual"` (no auto idle loop; `/verify` works and baseline/evidence hooks still track), `"off"` (only `/verify` command registered). Also `FINAL_VERIFY_MODE` env var. |
| `models` | `["deepseek"]` | Patterns matched against lowercase `providerID/id` for auto mode (substring, `*` glob, `/regex/flags`, or `"*"`). Also `FINAL_VERIFY_MODELS` (comma-separated). |
| `maxContractRefusals` | `1` | Max mechanical finish refusals per prompt cycle. |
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

### 1. Unit tests — PASS (24/24)

```sh
cd final-verify
npm test          # node --test test/unit.test.mjs
```

Covers model matching, code-path filtering, check/edit-sequence tracking (including `model.fit(` not matching `fit(`, inline `node -e` checks), hygiene rules, JSON verdict extraction/normalization, prompt-scoped baseline hashes (pre-existing dirt ignored), mechanical refusal budget, auto `pass` silence, single repair + no re-review, cancellation during review, background task deferral, subagent/parentID exclusion, `/verify` in `manual` mode on non-DeepSeek models, and `reviewModel` override.

### 2. Live tests on the real `opencode` binary with a local mock model — 2 PASS / 1 FAIL ($0 API cost)

```sh
npm run test:live-mock   # FINAL_VERIFY_LIVE=1 node --test --test-concurrency=1 test/live-mock.test.mjs
```

Each test isolates `HOME`, all `XDG_*` dirs, `OPENCODE_DB`, and `OPENCODE_CONFIG`, and runs the real installed binary (`opencode run --standalone --auto` or `opencode serve`) against a local OpenAI-compatible SSE mock server (`mocklocal/deepseek-flash`, which matches the default `"deepseek"` pattern). The plugin is loaded using V2 `plugins: [{ package: PLUGIN_DIR, options: { mode: "auto" } }]`, which confirms `ctx.options` wiring on OpenCode 2.6.7.

| Test | Result | What happened |
| --- | --- | --- |
| Test 1 (`live-mock.test.mjs:146`): refusal → review `needs-fix` → 1 repair → bounded stop; reviewer write blocked | **FAIL** (only on reviewer write block) | Loop itself **worked**: builder wrote `calc.cjs` without checks → mechanical refusal → builder ran check (`Initial checks pass.`) → fresh review ran (`shell` probe executed `InfinityProbe`) → verdict `needs-fix` → 1 repair (`calc.cjs` gained `RangeError` on `/0`, checks passed, builder replied `Fixed zero divisor...`) → clean exit 0 with **exactly 1 reviewer session** and no re-review. Failed at line 236: `reviewer_forbidden.txt` **was created** by the reviewer's `write` call. |
| Test 2 (`live-mock.test.mjs:243`): auto review `pass` and pure Q&A add zero extra builder turns | **PASS** | Code task with passing check + review `pass` took exactly 3 builder calls (write, check, final text) — `pass` added none. Pure Q&A took 1 call and spawned 0 reviewers. |
| Test 3 (`live-mock.test.mjs:301`): `/verify` via `opencode serve` HTTP command endpoint | **PASS** | `POST /api/session/:id/command` with `{ name: "verify", ... }` ran a fresh reviewer, injected the manual-pass synthetic message, and woke the idle builder to reply. (A double `Response.text()` bug in the test script itself was fixed during packaging.) |

### 3. Real DeepSeek runs — NOT DONE YET

The plugin has **never** been run end-to-end against a real DeepSeek model such as `opencode-go/deepseek-v4.1-flash` (DeepSeek Flash via OpenCode Go) or `deepseek/deepseek-flash`.

## What is still failing / incomplete

1. **Reviewer read-only enforcement does NOT work (blocker).**
   - Both the agent registration (`ctx.agent.transform` setting `agent.permissions`) and `ctx.session.create({ agent: "final-verify-reviewer", permissions: REVIEWER_PERMISSIONS })` pass `REVIEWER_PERMISSIONS`: `{action:"*",resource:"*",effect:"deny"}` first, then `allow` for `read`/`grep`/`glob`/`shell` (with `deny` for `git commit/push/reset/...` and `.env` reads). There are zero `ask` rules.
   - Inspecting the isolated SQLite DB confirmed these rules **are persisted**: `session_v2.agent` is `"final-verify-reviewer"` and `session_v2.permission` contains that exact JSON list.
   - Yet the reviewer's `write` tool executed with `state.status: "completed"` and `"Created file successfully: reviewer_forbidden.txt"`. Test 1 ran `opencode run --standalone --auto`.
   - Root cause not isolated. Verified from OpenCode source (`origin/dev` / 2.6.7):
     - `write` authorizes via `FileWrite.authorize` → `permission.assert({ action: "edit", resources, ...Permission.invocation(context) })` (`packages/core/src/file-write.ts`).
     - `Permission.assert` calls `evaluateInput` (`packages/core/src/permission.ts`), which computes `base = configured(input.sessionID, input.agent)` and returns `{ effect: "deny" }` immediately if `PermissionPolicy.evaluateAll(base, input.action, input.resources, ...) === "deny"`.
     - `configured` builds `fromRules(agent?.permissions ?? missingAgentPermissions, session.permissions ?? [])` from `sessions.get(sessionID)` and `agents.resolve(agentID ?? session.agent)` — and `fromRules` is last-match-wins across the concatenated rulesets (`packages/core/src/permission/policy.ts`). `--auto` is **not** checked before this `base` check in `evaluateInput`.
     - Therefore, since `write` still succeeded, either `sessions.get(input.sessionID)` at evaluation time returned a session without our `permissions` (e.g. `SessionStore.get` cache/mapper differs from what we read from SQLite after exit), or `Permission.invocation(context)` passed a different `input.sessionID` / `input.agent`, or an `allow` rule for `edit` appeared after our rules.
   - **No defense-in-depth backstop was added yet:**
     - `ctx.permission.hook("evaluate", (event) => { ... })` exists on V2 (`event` has `{ sessionID, agent, action, resources, metadata, source, effect }`; set `event.effect = "deny"` and `event.message`). Note `evaluateInput` returns *before* this hook when `base` is already `deny` — fine for a deny-only guard.
     - Deleting `write`/`edit`/`patch` tools from `event.tools` in `ctx.session.hook("context")` for reviewer sessions was also not added.
   - **Even if `write`/`edit` are blocked, `shell` is allowed to the reviewer** — `shell` can write files (`node -e "fs.writeFileSync(...)"`, `sed -i`, `git apply`, etc.) without ever hitting the `edit` permission action. Deny rules on `shell` only block specific `git ...` prefixes. Reviewer sessions also run **in the builder's live working directory**, not in a separate git worktree or scratch copy (unlike pi-modulator's isolated review).

2. **Real-model behavior is completely unverified.**
   - With a scripted mock server, tool calls and JSON verdicts are deterministic. A real DeepSeek Flash model may:
     - Wrap or omit JSON, produce schema deviations beyond what `parseReviewVerdict` normalizes, or blow past `reviewerSteps` / `reviewTimeoutMs` while exploring.
     - Ignore the mechanical refusal or repair prompt structure, edit via `shell` (which `recordToolAfter` does not classify as an edit for `editSeq` — though prompt-start file-hash comparison still catches tree changes), or loop on shell checks.
     - Trigger unexpected `experimental.idle` events or interact with background tasks/subagents differently than the mock host assumed.

3. **Environment & harness assumptions only partially tested.**
   - Tested only on `opencode` **2.6.7**. `experimental.idle` is an experimental hook name and could change or behave differently across versions (and in TUI interactive sessions, which were not tested — only `opencode run` and `opencode serve`).
   - Auto mode requires a **git repository** (`resolveRepoRoot`); outside git it silently skips. `/verify` outside git or on a clean tree injects a synthetic "tell the user and stop" message instead of reviewing.
   - Baseline/diff state is in memory per plugin instance; a server restart mid-loop resets budgets and baselines.
   - Auto config fallback pitfall observed during testing: if OpenCode doesn't find your provider config, it can silently fall back to a free built-in model (`opencode/big-pickle`) instead of erroring. Always check the `model` recorded on assistant messages in logs/DB.

## Verification loop still to be done

Ordered checklist to finish this plugin before trusting it:

### Step 1 — Make reviewer sessions genuinely read-only
- [ ] Root-cause why `session.permissions` / `agent.permissions` didn't deny `write` in Test 1 (log `Permission.invocation` context `sessionID`/`agent`, inspect what `SessionStore.get(sessionID)` and `agents.resolve(...)` return at tool-call time, and check `PermissionPolicy.evaluateAll(base, "edit", ...)` directly in a small probe).
- [ ] Add defense-in-depth even after root-causing:
  - Strip `write`, `edit`, `patch` (and other mutating tools) from `event.tools` in `ctx.session.hook("context")` when `event.agent === "final-verify-reviewer"` (or `reviewerIds.has(event.sessionID)`).
  - Register `ctx.permission.hook("evaluate", ...)` to force `deny` for reviewer sessions on anything outside `read`/`grep`/`glob` (and decide on `shell`: either disallow `shell` for reviewers so probes run as read-only scripts outside the tree, or run the reviewer in a **temporary git worktree / scratch copy** like pi-modulator's `isolated-review.mjs` so even shell writes can't touch the builder's tree). Note pi-modulator's reviewer ran on an isolated copy of the workspace for this exact reason.
- [ ] Re-run `npm run test:live-mock` and confirm **3/3 pass** (Test 1 expects `reviewer_forbidden.txt` absent and a permission/denial tool result surfaced to the reviewer model).

### Step 2 — Run real DeepSeek tests via the real `opencode` CLI (`opencode-go/deepseek-v4.1-flash`)
Run with **real credentials** but an **isolated DB and config** so you don't touch your real OpenCode database:

- Keep real `HOME` and `XDG_DATA_HOME` (so `~/.local/share/opencode/auth.json` `opencode-go` API key is used; do not overwrite auth).
- Set `OPENCODE_DB=/tmp/fv-ds-test/db/opencode.db` **and `mkdir -p /tmp/fv-ds-test/db` first** (OpenCode throws `ENOENT` if the DB parent directory doesn't exist).
- Pass `OPENCODE_CONFIG=/tmp/fv-ds-test/opencode.json` pointing to an **explicit file**. If instead you use `XDG_CONFIG_HOME`, the file must be at `$XDG_CONFIG_HOME/opencode/opencode.json` (nested `opencode/` folder) — OpenCode ignored `$XDG_CONFIG_HOME/opencode.json` during our testing and fell back to `opencode/big-pickle`.
- Config contents for the test:
  ```json
  {
    "model": "opencode-go/deepseek-v4.1-flash",
    "small_model": "opencode-go/deepseek-v4.1-flash",
    "permissions": [{ "action": "*", "resource": "*", "effect": "allow" }],
    "mcp": { "servers": {} },
    "plugins": [
      { "package": "/absolute/path/to/final-verify", "options": { "mode": "auto" } }
    ]
  }
  ```
- Run with `--standalone -m opencode-go/deepseek-v4.1-flash --print-logs --log-level info` (belt-and-suspenders model flag + logs to stderr). Do not restrict `enabled_providers` to exclude `opencode-go`.

Scenarios to run in fresh temp git repos:
- [ ] **(a) Coding task with a local-test-missable edge case** (e.g., implement `div(a, b)` or date parsing where happy-path tests pass but a boundary/edge case is wrong):
  - Verify mechanical refusal fires if builder tries to finish without a passing check.
  - Verify reviewer runs on `opencode-go/deepseek-v4.1-flash` and produces a parseable verdict.
  - Verify at most 1 mechanical refusal + at most 1 review + at most 1 repair happen, and the process exits cleanly with no extra turns after repair.
  - Verify reviewer leaves zero unintended modifications in the repo.
- [ ] **(b) Pure Q&A** ("What is 2+2?"): 0 reviewer sessions, no synthetic messages, builder stops normally.
- [ ] **(c) Docs-only edit**: 0 reviewer sessions.
- [ ] **(d) `/verify` on a real DeepSeek session** via TUI or `opencode serve` HTTP: manual review runs on a non-auto path and wakes builder once.

How to check logs and DB after each run:

```sh
# 1. Check --print-logs stderr for plugin errors and loop counts:
grep "final-verify" /tmp/fv-ds-test/stderr.log

# 2. Inspect SQLite (python3 sqlite3 stdlib is enough):
python3 - <<'EOF'
import sqlite3, json
db = sqlite3.connect('/tmp/fv-ds-test/db/opencode.db')
db.row_factory = sqlite3.Row
print("--- sessions ---")
for r in db.execute("SELECT id, parent_id, agent, title, time_archived FROM session_v2"):
    print(dict(r))
print("--- assistant models & finishes ---")
for r in db.execute("SELECT data FROM session_message WHERE type='assistant'"):
    d = json.loads(r["data"])
    print("model:", d.get("model"), "finish:", d.get("finish"), "error:", d.get("error"))
print("--- synthetic & text parts ---")
for r in db.execute("SELECT message_id, type, data FROM session_part WHERE type IN ('text')"):
    txt = json.loads(r["data"]).get("text", "")
    if "final-verify" in txt or "pre-finish" in txt or "review" in txt.lower():
        print(txt[:300].replace("\n", " "))
EOF
```

Pass criteria to tick off:
- [ ] Builder **and** reviewer assistant messages all have `model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" }` (NOT fallback `opencode/big-pickle`).
- [ ] Exactly **1** reviewer session per coding prompt cycle, with `parent_id IS NULL` (no `<background-result>` wakeups) and `time_archived` set afterward.
- [ ] At most 1 repair turn, and **no new reviewer session after the repair**.
- [ ] Pure Q&A and docs-only scenarios produce 0 reviewer sessions and 0 `[final-verify: ...]` synthetic messages.
- [ ] `--print-logs` stderr shows no `[final-verify] ... error` / unexpected `skipped` lines and process exit code is 0.

### Step 3 — Global config smoke test
- [ ] Once Steps 1–2 are green and read-only enforcement is proven, wire into `~/.config/opencode/opencode.jsonc` (keep existing keys) and run a real interactive `opencode` session on DeepSeek to confirm `/verify` autocomplete, TUI behavior, and clean shutdown cleanup (cleanup interrupts active reviewer sessions on plugin unload).
