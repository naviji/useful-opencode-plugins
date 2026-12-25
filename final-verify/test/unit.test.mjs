import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { modelMatchesPatterns, isCodePath, resolveConfig, parseModelRef } from "../src/config.js";
import { captureWorkingState, readUntrackedContents, suggestProjectChecks } from "../src/git.js";
import { createSandbox, redirectShellInput } from "../src/sandbox.js";
import {
  createEvidence,
  recordToolAfter,
  classifyCheckCommand,
  computeMechanicalProblems,
  checkDiffHygiene,
} from "../src/evidence.js";
import { parseReviewVerdict, extractJsonObject, selectFindingsForRepair, formatRepairPrompt, formatContractRefusal } from "../src/verdict.js";
import { setupFinalVerify, extractLastAssistantReply } from "../src/plugin.js";

const TMP_BASE = realpathSync(tmpdir());

function makeTempDir(prefix = "fv-unit-") {
  const dir = mkdtempSync(join(TMP_BASE, prefix));
  return dir;
}

function makeGitRepo(t, files = {}) {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
  git("init", "--quiet");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a + b;\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: "node --test", typecheck: "tsc --noEmit" } }, null, 2));
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
  git("add", ".");
  git("commit", "--quiet", "-m", "init");
  return { dir, git };
}

// ---------- config ----------

test("model matching defaults to DeepSeek across providers and never matches frontier models", () => {
  const cfg = resolveConfig({}, {});
  assert.equal(cfg.mode, "manual", "safe default mode is manual (opt-in auto)");
  assert.deepEqual(cfg.models, ["deepseek"]);
  assert.ok(modelMatchesPatterns({ providerID: "deepseek", id: "deepseek-flash" }, cfg.models));
  assert.ok(modelMatchesPatterns({ providerID: "opencode-go", id: "deepseek-v4.1-flash" }, cfg.models));
  assert.ok(modelMatchesPatterns({ providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214" }, cfg.models));
  assert.equal(modelMatchesPatterns({ providerID: "anthropic", id: "claude-opus-5-5" }, cfg.models), false);
  assert.equal(modelMatchesPatterns({ providerID: "openai", id: "gpt-6-luna" }, cfg.models), false);
  assert.ok(modelMatchesPatterns({ providerID: "openai", id: "o3-mini" }, ["o3-mini"]));
  assert.ok(modelMatchesPatterns({ providerID: "openrouter", id: "qwen/qwen4-35b" }, ["*/qwen/*"]));
  assert.ok(modelMatchesPatterns({ providerID: "deepseek", id: "deepseek-v4-flash" }, ["/deepseek-v\\d+/"]));
});

test("isCodePath excludes docs, lockfiles, and assets", () => {
  const cfg = resolveConfig({}, {});
  assert.ok(isCodePath("src/server.ts", cfg));
  assert.ok(isCodePath("main.c", cfg));
  assert.equal(isCodePath("README.md", cfg), false);
  assert.equal(isCodePath("docs/guide.mdx", cfg), false);
  assert.equal(isCodePath("package-lock.json", cfg), false);
  assert.equal(isCodePath(".gitignore", cfg), false);
  assert.equal(isCodePath("logo.svg", cfg), false);
});

test("parseModelRef handles strings, refs, and modelID variants", () => {
  assert.deepEqual(parseModelRef("opencode-go/deepseek-v4.1-flash"), { providerID: "opencode-go", id: "deepseek-v4.1-flash" });
  assert.deepEqual(parseModelRef({ providerID: "p", modelID: "m", variant: "max" }), { providerID: "p", id: "m", variant: "max" });
  assert.equal(parseModelRef("bad"), null);
});

// ---------- evidence ----------

test("check command classification ignores lookups and --help/--version", () => {
  assert.equal(classifyCheckCommand("npm test"), "test");
  assert.equal(classifyCheckCommand("python -m pytest tests/ -x"), "test");
  assert.equal(classifyCheckCommand("npx tsc --noEmit"), "typecheck");
  assert.equal(classifyCheckCommand("cargo test --release"), "test");
  assert.equal(classifyCheckCommand("npm run build"), "build");
  assert.equal(classifyCheckCommand("git status"), null);
  assert.equal(classifyCheckCommand("git diff"), null);
  assert.equal(classifyCheckCommand("cat package.json"), null);
  assert.equal(classifyCheckCommand("ls -la"), null);
  assert.equal(classifyCheckCommand("node --version"), null);
  assert.equal(classifyCheckCommand('node -e "require(\'./lib\').f()"'), "test");
  assert.equal(classifyCheckCommand('python3 -c "import lib; lib.f()"'), "test");
  assert.equal(classifyCheckCommand("npm test --help"), null);
});

test("evidence tracks edit clock, post-edit checks, regressions, and diff reads", () => {
  const ev = createEvidence();
  // Pre-existing check before any edit.
  recordToolAfter(ev, { tool: "shell", input: { command: "npm test" }, status: "completed", result: { metadata: { exit: 0 } } }, 1000);
  assert.equal(ev.checks[0].editSeq, ev.editSeq); // no edits yet

  // Failed edit does not move edit clock.
  recordToolAfter(ev, { tool: "edit", input: { path: "app.js" }, status: "error", error: { message: "mismatch" } }, 1500);
  assert.equal(ev.editCalls, 0);

  // Successful edit at t=2000 invalidates earlier green run dynamically (even within same ms).
  recordToolAfter(ev, { tool: "write", input: { path: "app.js" }, status: "completed" }, 2000);
  assert.notEqual(ev.checks[0].editSeq, ev.editSeq);
  let problems = computeMechanicalProblems(ev, { codeChanged: true });
  assert.ok(problems.some((p) => /no test, typecheck, lint, or build command ran after your latest edit/i.test(p)));

  // Running only `git diff --stat` does not count as a check or full diff read.
  recordToolAfter(ev, { tool: "shell", input: { command: "git diff --stat" }, status: "completed", result: { metadata: { exit: 0 } } }, 2100);
  assert.equal(ev.diffReadsAfterEdit, 0);

  // Post-edit test pass clears unverified problem.
  recordToolAfter(ev, { tool: "shell", input: { command: "npm test" }, status: "completed", result: { metadata: { exit: 0 } } }, 3000);
  assert.deepEqual(computeMechanicalProblems(ev, { codeChanged: true }), []);
  assert.equal(ev.diffReadsAfterEdit, 0);
  recordToolAfter(ev, { tool: "shell", input: { command: "git diff" }, status: "completed", result: { metadata: { exit: 0 } } }, 3100);
  assert.equal(ev.diffReadsAfterEdit, 1);

  // Regression on npm test even if another check passes afterwards.
  recordToolAfter(ev, { tool: "shell", input: { command: "npm test" }, status: "completed", result: { metadata: { exit: 1 } } }, 3200);
  recordToolAfter(ev, { tool: "shell", input: { command: "tsc --noEmit" }, status: "completed", result: { metadata: { exit: 0 } } }, 3300);
  problems = computeMechanicalProblems(ev, { codeChanged: true });
  assert.ok(problems.some((p) => /previously passing check\(s\) now fail/i.test(p)));

  // Shell file modification counts as an edit.
  recordToolAfter(ev, { tool: "shell", input: { command: "sed -i '' 's/a/b/' app.js" }, status: "completed", result: { metadata: { exit: 0 } } }, 4000);
  assert.ok(ev.lastEditAt === 4000);
});

test("diff hygiene flags only added problem lines and stray artifacts", () => {
  const diff = [
    "diff --git a/src/x.test.js b/src/x.test.js",
    "--- a/src/x.test.js",
    "+++ b/src/x.test.js",
    "@@ -1,2 +1,4 @@",
    " const ok = true;",
    "+it.only('focuses', () => {});",
    "+<<<<<<< HEAD",
  ].join("\n");
  const problems = checkDiffHygiene(diff, ["src/x.test.js.orig"]);
  assert.equal(problems.length, 3);
  assert.deepEqual(checkDiffHygiene(" const clean = 1;", []), []);
  // `model.fit(` in ML code must NOT be mistaken for Jasmine's `fit(`.
  assert.deepEqual(checkDiffHygiene("+++ b/train.py\n+model.fit(x, y)\n", []), []);
});

// ---------- verdict parsing & formatting ----------

test("verdict parser handles fences, prose, escaped quotes, and braces inside strings", () => {
  const raw = `Here is my verdict:\n\`\`\`json\n{\n "verdict": "pass",\n "summary": "Checked { braces } and \\"quoted\\" text",\n "findings": [],\n "limitations": []\n}\n\`\`\`\nThanks!`;
  const res = parseReviewVerdict(raw);
  assert.equal(res.ok, true);
  assert.equal(res.verdict.verdict, "pass");
  assert.match(res.verdict.summary, /Checked \{ braces \}/);
});

test("verdict normalization prevents demotion, nit-loops, and contradictory pass", () => {
  // 1. pass with HIGH finding -> needs-fix
  const r1 = parseReviewVerdict(JSON.stringify({
    verdict: "pass",
    summary: "looks ok",
    findings: [{ severity: "HIGH", title: "Off by one", file: "a.js", line: 3, evidence: "idx <= len", correction: "use <" }],
  }));
  assert.equal(r1.verdict.verdict, "needs-fix");

  // 2. HIGH marked actionable:false -> escalated to actionable (anti-demotion)
  const r2 = parseReviewVerdict(JSON.stringify({
    verdict: "pass",
    findings: [{ severity: "HIGH", actionable: false, category: "security", title: "Path traversal", evidence: "open(userPath)" }],
  }));
  assert.equal(r2.verdict.verdict, "needs-fix");
  assert.equal(r2.verdict.findings[0].actionable, true);

  // 3. needs-fix with only LOW nits -> pass (no repair over nits)
  const r3 = parseReviewVerdict(JSON.stringify({
    verdict: "needs-fix",
    findings: [{ severity: "LOW", title: "Rename variable", category: "style", actionable: true }],
  }));
  assert.equal(r3.verdict.verdict, "pass");

  // 4. needs-fix with empty findings and summary -> actionable summary finding
  const r4 = parseReviewVerdict(JSON.stringify({ verdict: "needs-fix", summary: "Boundary > vs >= wrong in clamp", findings: [] }));
  assert.equal(r4.verdict.verdict, "needs-fix");
  assert.equal(r4.verdict.findings.length, 1);
  assert.match(r4.verdict.findings[0].title, /Boundary/);

  // 5. non-verdict JSON or garbage -> not ok (never triggers repair)
  assert.equal(parseReviewVerdict("No bugs found, ship it!").ok, false);
  assert.equal(parseReviewVerdict('{"note": "hello {world}"}').ok, false);
  assert.equal(extractJsonObject('prefix {"a": "unterminated'), null);
});

test("repair formatting is capped and carries rejection evidence rules", () => {
  const parsed = parseReviewVerdict(JSON.stringify({
    verdict: "needs-fix",
    summary: "Multiple issues",
    findings: Array.from({ length: 25 }, (_, i) => ({
      id: `F${i + 1}`,
      severity: i % 3 === 0 ? "HIGH" : "MED",
      title: `Bug ${i + 1} ` + "x".repeat(300),
      evidence: "E".repeat(3000),
      correction: "C".repeat(2000),
      file: "src/a.js",
      line: i + 1,
    })),
  }));
  const prompt = formatRepairPrompt({ verdict: parsed.verdict, suggestedChecks: ["npm test"], baseRef: "abc123def456" });
  assert.ok(prompt.length < 14_000, `prompt length ${prompt.length}`);
  assert.match(prompt, /relative\/path:line:/);
  assert.match(prompt, /at least 8 characters/);
  assert.match(prompt, /single bounded repair pass/);
  assert.match(prompt, /npm test/);
  const sel = selectFindingsForRepair(parsed.verdict);
  assert.equal(sel.selected.length, 8);
  assert.equal(sel.omitted, 17);
});

// ---------- mock OpenCode host for state machine tests ----------

function createMockHost(t, { repoDir, model = { providerID: "deepseek", id: "deepseek-flash" }, reviewerReplies = [], options = {}, builderScripts = [] } = {}) {
  const sessions = new Map();
  let seq = 0;
  const synthetics = [];
  const reviewerPrompts = [];
  const interrupts = [];
  const hooks = { session: {}, tool: {} };
  const commands = new Map();
  const agents = new Map();
  const subscribers = new Set();
  const reviewerQueue = [...reviewerReplies];

  function makeSessionObj(id, input = {}) {
    const obj = {
      id,
      parentID: input.parentID,
      agent: input.agent,
      model: input.model ?? model,
      location: { directory: input.location?.directory ?? repoDir },
      metadata: input.metadata ?? {},
      permissions: input.permissions,
      archived: false,
      title: input.title,
      messages: [],
    };
    return obj;
  }

  const root = makeSessionObj("ses_builder", { model, title: "Builder" });
  sessions.set(root.id, root);

  const ctx = {
    options: { mode: "auto", ...options },
    app: { version: "2.6.7" },
    location: { directory: repoDir, project: { id: "p", directory: repoDir, canonical: repoDir } },
    agent: {
      async transform(cb) {
        cb({
          update(id, fn) {
            const a = agents.get(id) ?? { id, mode: "primary", hidden: false, permissions: [] };
            fn(a);
            agents.set(id, a);
          },
        });
      },
      async list() { return [...agents.values()]; },
      async get({ agentID }) { return agents.get(agentID); },
    },
    command: {
      async transform(cb) {
        cb({ add(def) { commands.set(def.name, def); } });
      },
    },
    event: {
      subscribe({ signal } = {}) {
        const sub = {
          queue: [],
          wake: null,
          push(ev) { this.queue.push(ev); this.wake?.(); },
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise((resolve, reject) => {
                const check = () => {
                  if (signal?.aborted) return resolve({ done: true });
                  if (sub.queue.length) return resolve({ value: sub.queue.shift(), done: false });
                  sub.wake = check;
                };
                check();
              }),
            };
          },
        };
        subscribers.add(sub);
        signal?.addEventListener("abort", () => { subscribers.delete(sub); sub.wake?.(); }, { once: true });
        return sub;
      },
    },
    session: {
      hook: async (name, cb) => { hooks.session[name] = cb; },
      async get({ sessionID }) {
        const s = sessions.get(sessionID);
        if (!s) throw new Error("session not found");
        return s;
      },
      async create(input) {
        seq += 1;
        const s = makeSessionObj(`ses_created_${seq}`, input);
        sessions.set(s.id, s);
        return s;
      },
      async prompt({ sessionID, text }) {
        const s = sessions.get(sessionID);
        s.messages.push({ type: "user", text });
        if (s.metadata?.finalVerifyReviewer) {
          reviewerPrompts.push({ sessionID, text });
          // Like real OpenCode: prompt queues and returns immediately; work runs in background.
          s.interrupted = false;
          s.running = (async () => {
            const next = reviewerQueue.length ? reviewerQueue.shift() : '{"verdict":"pass","summary":"default pass","findings":[],"limitations":[]}';
            const replyText = typeof next === "function" ? await next({ text, sessionID, host }) : next;
            if (!s.interrupted) {
              s.messages.push({ type: "assistant", content: [{ type: "text", text: replyText }], finish: "stop" });
            }
          })();
          s.running.catch(() => {});
        }
        return { type: "user", text };
      },
      async wait({ sessionID }) {
        const s = sessions.get(sessionID);
        if (!s?.running) return;
        await Promise.race([
          s.running,
          new Promise((resolve) => { s.interruptResolve = resolve; }),
        ]);
        return;
      },
      async context({ sessionID }) {
        const s = sessions.get(sessionID);
        return [...s.messages, { type: "idle", outcome: s.interrupted ? "interrupted" : "succeeded" }];
      },
      async synthetic(input) {
        synthetics.push(input);
        const s = sessions.get(input.sessionID);
        if (s) s.messages.push({ type: "synthetic", text: input.text });
        return { type: "synthetic", text: input.text };
      },
      async interrupt({ sessionID }) {
        interrupts.push(sessionID);
        const s = sessions.get(sessionID);
        if (s) {
          s.interrupted = true;
          s.interruptResolve?.();
        }
        return { interrupted: true };
      },
      async update({ sessionID, archived, title }) {
        const s = sessions.get(sessionID);
        if (s) {
          if (archived !== undefined) s.archived = archived;
          if (title !== undefined) s.title = title;
        }
        return;
      },
    },
    tool: {
      hook: async (name, cb) => { hooks.tool[name] = cb; },
    },
  };

  const host = {
    ctx,
    root,
    sessions,
    synthetics,
    reviewerPrompts,
    interrupts,
    hooks,
    commands,
    agents,
    reviewerQueue,
    emitEvent(ev) {
      for (const sub of subscribers) sub.push(ev);
    },
    async fireIdle(background = []) {
      // experimental.idle awaits review completion or admission of continuation input.
      await hooks.session["experimental.idle"]({ sessionID: root.id, background });
    },
    async firePrompt(text) {
      await hooks.session.prompt({ sessionID: root.id, prompt: { text } });
    },
    async toolAfter(tool, input, result, status = "completed") {
      await hooks.tool["execute.after"]({ sessionID: root.id, tool, input, status, ...(status === "error" ? { error: result } : { result }) });
    },
    cleanup: null,
  };

  let cleanup;
  const ready = setupFinalVerify(ctx).then((c) => { cleanup = c; host.cleanup = c; return c; });
  t.after(async () => {
    if (cleanup) await cleanup();
  });
  host.ready = () => ready;
  return host;
}

test("extractLastAssistantReply skips trailing idle records and reasoning parts", () => {
  const msgs = [
    { type: "user", text: "hi" },
    { type: "assistant", content: [{ type: "reasoning", text: "thinking..." }, { type: "text", text: "first" }] },
    { type: "assistant", content: [{ type: "text", text: "final answer" }], finish: "stop" },
    { type: "idle", outcome: "succeeded" },
  ];
  assert.deepEqual(extractLastAssistantReply(msgs), { text: "final answer", error: null });
});

test("auto: pure Q&A, non-DeepSeek models, and doc-only edits add zero tokens/sessions", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, { repoDir: dir });
  await host.ready();

  // 1. Pure Q&A on DeepSeek -> nothing
  await host.firePrompt("Explain what app.js does");
  await host.fireIdle();
  assert.equal(host.synthetics.length, 0);
  assert.equal(host.reviewerPrompts.length, 0);

  // 2. Non-DeepSeek model editing code without checks -> untouched
  host.root.model = { providerID: "anthropic", id: "claude-opus-5-5" };
  await host.hooks.session.context({ sessionID: host.root.id, model: host.root.model });
  await host.firePrompt("Edit app.js");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a - b;\n");
  await host.toolAfter("edit", { path: "app.js" }, { content: [{ type: "text", text: "ok" }], metadata: {} });
  await host.fireIdle();
  assert.equal(host.synthetics.length, 0);
  assert.equal(host.reviewerPrompts.length, 0);

  // 3. DeepSeek editing ONLY README.md -> untouched
  host.root.model = { providerID: "deepseek", id: "deepseek-flash" };
  await host.firePrompt("Update README");
  writeFileSync(join(dir, "README.md"), "# Hi\n");
  await host.toolAfter("write", { path: "README.md" }, { content: [{ type: "text", text: "ok" }], metadata: {} });
  await host.fireIdle();
  assert.equal(host.synthetics.length, 0);
  assert.equal(host.reviewerPrompts.length, 0);
});

test("auto: end-of-build contract refuses once when checks are missing, then reviews once and stays silent on pass", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, {
    repoDir: dir,
    reviewerReplies: ['{"verdict":"pass","summary":"Verified add behavior","findings":[],"limitations":[]}'],
  });
  await host.ready();

  await host.firePrompt("Make add multiply instead");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a * b;\n");
  await host.toolAfter("edit", { path: "app.js" }, { content: [{ type: "text", text: "ok" }], metadata: {} });

  // Finish attempt 1 -> mechanical refusal (no checks after edit).
  await host.fireIdle();
  assert.equal(host.synthetics.length, 1);
  assert.match(host.synthetics[0].text, /final-verify: pre-finish check/);
  assert.match(host.synthetics[0].text, /no test, typecheck, lint, or build command ran/i);
  assert.match(host.synthetics[0].text, /Requirements → changes/);
  assert.equal(host.reviewerPrompts.length, 0, "review must wait until mechanical gate runs or budget used");

  // Builder still doesn't run checks and stops again -> contract refusal budget exhausted (no 2nd nag).
  // Reviewer prompt should see the missing-check ground truth.
  await host.fireIdle();
  assert.equal(host.synthetics.length, 1, "mechanical refusal capped at 1 per prompt cycle");
  assert.equal(host.reviewerPrompts.length, 1, "independent review ran");
  assert.match(host.reviewerPrompts[0].text, /no test, typecheck, lint, or build command ran/i);
  assert.match(host.reviewerPrompts[0].text, /a \* b/);

  // Reviewer passed -> zero extra messages to builder, stage is done, further idle does nothing.
  assert.equal(host.synthetics.length, 1);
  await host.fireIdle();
  assert.equal(host.synthetics.length, 1);
  assert.equal(host.reviewerPrompts.length, 1);
});

test("auto: clean checks go straight to review; needs-fix triggers exactly ONE repair and NO re-review", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, {
    repoDir: dir,
    reviewerReplies: [JSON.stringify({
      verdict: "needs-fix",
      summary: "Boundary check missing on 0",
      findings: [{
        id: "F1", severity: "HIGH", category: "correctness", file: "app.js", line: 1, actionable: true,
        title: "Division by zero returns Infinity", evidence: "b=0 -> Infinity", correction: "Throw RangeError when b === 0",
      }],
    })],
  });
  await host.ready();

  await host.firePrompt("Implement divide(a, b) with tests");
  writeFileSync(join(dir, "app.js"), "export const divide = (a, b) => a / b;\n");
  await host.toolAfter("edit", { path: "app.js" }, { content: [{ type: "text", text: "ok" }], metadata: {} });
  await host.toolAfter("shell", { command: "npm test" }, { content: [{ type: "text", text: "pass" }], metadata: { exit: 0 } });

  // Finish attempt 1 -> review runs -> needs-fix -> one repair synthetic admitted.
  await host.fireIdle();

  assert.equal(host.synthetics.length, 1, "only one repair synthetic sent to builder");
  assert.equal(host.synthetics[0].metadata.kind, "repair");
  assert.match(host.synthetics[0].text, /Division by zero returns Infinity/);
  assert.equal(host.reviewerPrompts.length, 1, "repair is NOT re-reviewed (1 review total)");

  // Builder performs repair turn: edits code, runs checks after edit, then tries to finish.
  writeFileSync(join(dir, "app.js"), "export const divide = (a, b) => { if (b === 0) throw new RangeError('div0'); return a / b; };\n");
  await host.toolAfter("edit", { path: "app.js" }, { content: [{ type: "text", text: "ok" }], metadata: {} });
  await host.toolAfter("shell", { command: "npm test" }, { content: [{ type: "text", text: "pass" }], metadata: { exit: 0 } });
  await host.fireIdle();

  // After repair turn completes, another idle stays quiet (no re-review).
  await host.fireIdle();
  assert.equal(host.synthetics.length, 1);
  assert.equal(host.reviewerPrompts.length, 1);

  // A NEW user prompt starts a fresh budget cycle.
  await host.firePrompt("Now add tests for the RangeError too");
  writeFileSync(join(dir, "app.test.js"), "import test from 'node:test';\n");
  await host.toolAfter("edit", { path: "app.test.js" }, { content: [{ type: "text", text: "ok" }], metadata: {} });
  await host.toolAfter("shell", { command: "npm test" }, { content: [{ type: "text", text: "pass" }], metadata: { exit: 0 } });
  await host.fireIdle();
  assert.equal(host.reviewerPrompts.length, 2, "new user prompt gets its own review budget");
});

test("git snapshot detects edits made via shell and commits made during the build", async (t) => {
  const { dir, git } = makeGitRepo(t);
  const host = createMockHost(t, { repoDir: dir });
  await host.ready();

  await host.firePrompt("Change app.js via commit");
  // Commit inside the build (working tree ends up clean vs HEAD, but changed vs session baseRef!).
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a + b + 1;\n");
  git("add", "app.js");
  git("commit", "--quiet", "-m", "builder commit");
  await host.fireIdle();

  assert.equal(host.synthetics.length, 1, "contract gate triggered even though working tree was clean after commit");
  assert.match(host.synthetics[0].text, /app\.js/);
});

test("reviewer sessions use read-only non-prompting permissions, no parentID, and builder model", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, {
    repoDir: dir,
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    reviewerReplies: ['{"verdict":"pass","summary":"ok","findings":[]}'],
  });
  await host.ready();
  const agent = host.agents.get("final-verify-reviewer");
  assert.ok(agent, "reviewer agent registered");
  assert.equal(agent.hidden, true);
  assert.match(agent.system, /read-only code reviewer/i);
  assert.ok(agent.permissions.every((r) => r.effect !== "ask"), "agent permissions never ask");

  await host.firePrompt("Implement feature");
  writeFileSync(join(dir, "new.js"), "export const x = 1;\n");
  await host.toolAfter("shell", { command: "npm test" }, { metadata: { exit: 0 } });
  await host.fireIdle();

  const reviewerSession = [...host.sessions.values()].find((s) => s.metadata?.finalVerifyReviewer);
  assert.ok(reviewerSession, "reviewer session created");
  assert.equal(reviewerSession.parentID, undefined, "no parentID so reviewer never sends subagent wake to builder");
  assert.deepEqual(reviewerSession.model, { providerID: "opencode-go", id: "deepseek-v4.1-flash" });
  assert.equal(reviewerSession.archived, true, "reviewer session archived after run");
  assert.ok(reviewerSession.permissions.every((r) => r.effect !== "ask"));
  assert.ok(reviewerSession.permissions.some((r) => r.action === "*" && r.effect === "deny"));
});

test("invalid reviewer JSON is retried once and fails open without touching builder", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, {
    repoDir: dir,
    reviewerReplies: ["I think this is fine, ship it", "Still prose, no JSON"],
  });
  await host.ready();
  await host.firePrompt("Edit app.js");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a + b + 2;\n");
  await host.toolAfter("edit", { path: "app.js" }, { metadata: {} });
  await host.toolAfter("shell", { command: "npm test" }, { metadata: { exit: 0 } });
  await host.fireIdle();

  assert.equal(host.reviewerPrompts.length, 2, "one formatting retry attempted");
  assert.equal(host.synthetics.length, 0, "builder never receives a repair on unparseable reviewer output");
});

test("invalid reviewer JSON then valid retry recovers verdict", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, {
    repoDir: dir,
    reviewerReplies: [
      "Sure! Here is my review...",
      '{"verdict":"pass","summary":"Recovered clean review","findings":[],"limitations":[]}',
    ],
  });
  await host.ready();
  await host.firePrompt("Edit app.js");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a + b + 3;\n");
  await host.toolAfter("edit", { path: "app.js" }, { metadata: {} });
  await host.toolAfter("shell", { command: "npm test" }, { metadata: { exit: 0 } });
  await host.fireIdle();

  assert.equal(host.reviewerPrompts.length, 2);
  assert.equal(host.synthetics.length, 0, "recovered pass stays silent in auto mode");
});

test("interruption during review cancels reviewer and never injects repair findings", async (t) => {
  const { dir } = makeGitRepo(t);
  let releaseReviewer;
  const gate = new Promise((r) => { releaseReviewer = r; });
  const host = createMockHost(t, {
    repoDir: dir,
    reviewerReplies: [async () => {
      await gate;
      return '{"verdict":"needs-fix","summary":"late","findings":[{"severity":"HIGH","title":"Late issue","evidence":"x"}]}';
    }],
  });
  await host.ready();
  await host.firePrompt("Edit app.js");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a + b + 4;\n");
  await host.toolAfter("edit", { path: "app.js" }, { metadata: {} });
  await host.toolAfter("shell", { command: "npm test" }, { metadata: { exit: 0 } });

  const idlePromise = host.hooks.session["experimental.idle"]({ sessionID: host.root.id, background: [] });
  // Once the reviewer is running, the user interrupts the builder.
  for (let i = 0; i < 500 && host.reviewerPrompts.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
  host.emitEvent({ type: "session.execution.interrupted", data: { sessionID: host.root.id } });
  await new Promise((r) => setTimeout(r, 20));
  releaseReviewer();
  await idlePromise;

  const st = host.cleanup._test.states.get(host.root.id);
  assert.equal(st.interrupted, true);
  assert.ok(host.interrupts.length >= 1, "reviewer session interrupted");
  assert.equal(host.synthetics.length, 0, "cancelled review never sends repair to builder");

  // Subsequent idle while interrupted stays quiet.
  await host.fireIdle();
  assert.equal(host.synthetics.length, 0);
});

test("background work owned by session defers verification until background completes", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, { repoDir: dir });
  await host.ready();
  await host.firePrompt("Edit app.js");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a + b + 5;\n");
  await host.toolAfter("edit", { path: "app.js" }, { metadata: {} });

  await host.fireIdle([{ kind: "shell", sessionID: host.root.id, shellID: "sh1", command: "npm test" }]);
  assert.equal(host.synthetics.length, 0);
  assert.equal(host.reviewerPrompts.length, 0);

  await host.fireIdle([]);
  assert.equal(host.synthetics.length, 1);
});

test("subagent child sessions are ignored by auto verification", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, { repoDir: dir });
  await host.ready();
  const child = await host.ctx.session.create({ parentID: host.root.id, title: "child" });
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a * 99;\n");
  await host.toolAfter("edit", { path: "app.js" }, { metadata: {} });
  await host.hooks.session["experimental.idle"]({ sessionID: child.id, background: [] });
  assert.equal(host.synthetics.length, 0);
  assert.equal(host.reviewerPrompts.length, 0);
});

test("manual /verify works on frontier models, reports pass, and suppresses duplicate auto review", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, {
    repoDir: dir,
    model: { providerID: "openai", id: "gpt-6-luna" },
    options: { mode: "manual" },
    reviewerReplies: ['{"verdict":"pass","summary":"Manual audit clean","findings":[],"limitations":["did not run e2e"]}'],
  });
  await host.ready();
  const cmd = host.commands.get("verify");
  assert.ok(cmd, "/verify command registered");

  await host.firePrompt("Please edit app.js");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a - b;\n");
  await host.toolAfter("edit", { path: "app.js" }, { metadata: {} });

  // Auto mode in `manual` mode never fires.
  await host.fireIdle();
  assert.equal(host.reviewerPrompts.length, 0);

  // Manual /verify with focus text runs even on OpenAI model.
  await cmd.execute({ sessionID: host.root.id, prompt: { text: "focus on subtraction edge cases" } });
  const st = host.cleanup._test.states.get(host.root.id);
  await st.pendingWork;
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(host.reviewerPrompts.length, 1, "manual review ran on frontier model");
  assert.match(host.reviewerPrompts[0].text, /focus on subtraction edge cases/);
  assert.equal(host.synthetics.length, 1, "manual pass sends user-visible confirmation via builder");
  assert.equal(host.synthetics[0].metadata.kind, "manual-pass");

  // Subsequent auto idle on DeepSeek model still respects reviewCount === 1.
  host.root.model = { providerID: "deepseek", id: "deepseek-flash" };
  await host.fireIdle();
  assert.equal(host.reviewerPrompts.length, 1);
});

test("manual /verify on clean tree does not spawn a reviewer session", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, { repoDir: dir });
  await host.ready();
  await host.firePrompt("Initial prompt");
  await host.commands.get("verify").execute({ sessionID: host.root.id, prompt: { text: "" } });
  const st = host.cleanup._test.states.get(host.root.id);
  await st.pendingWork;
  assert.equal(host.reviewerPrompts.length, 0);
  assert.equal(host.synthetics.length, 1);
  assert.equal(host.synthetics[0].metadata.kind, "manual-no-changes");
});

test("reviewer model override option is honored", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, {
    repoDir: dir,
    options: { reviewModel: "openrouter/deepseek/deepseek-v4.1-flash" },
    reviewerReplies: ['{"verdict":"pass","findings":[]}'],
  });
  await host.ready();
  await host.firePrompt("Edit app.js");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a + 42;\n");
  await host.toolAfter("edit", { path: "app.js" }, { metadata: {} });
  await host.toolAfter("shell", { command: "npm test" }, { metadata: { exit: 0 } });
  await host.fireIdle();
  const rev = [...host.sessions.values()].find((s) => s.metadata?.finalVerifyReviewer);
  assert.deepEqual(rev.model, { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" });
});

test("suggestProjectChecks only suggests real package.json scripts", () => {
  const dir = makeTempDir();
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test", typecheck: "tsc --noEmit" } }));
    assert.deepEqual(suggestProjectChecks(dir), ["npm test", "npm run typecheck"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("global rules appended to the agent never reach reviewer session permissions", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, { repoDir: dir });
  await host.ready();
  // OpenCode's config layer mutates the agent's array in place exactly like this.
  host.agents.get("final-verify-reviewer").permissions.push({ action: "*", resource: "*", effect: "allow" });
  await host.firePrompt("Edit");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => b + a;\n");
  await host.toolAfter("shell", { command: "npm test" }, { metadata: { exit: 0 } });
  await host.fireIdle();
  const rev = [...host.sessions.values()].find((s) => s.metadata?.finalVerifyReviewer);
  assert.equal(rev.permissions.some((r) => r.action === "*" && r.effect === "allow"), false);
  assert.equal(rev.permissions.findLast((r) => ["*", "edit"].includes(r.action)).effect, "deny");
});

test("reviewer tool calls: edits rejected, shell redirected into a copy that is removed afterwards", async (t) => {
  const { dir } = makeGitRepo(t);
  let seen;
  const host = createMockHost(t, {
    repoDir: dir,
    reviewerReplies: [async ({ sessionID }) => {
      const before = host.hooks.tool["execute.before"];
      const base = { agent: "final-verify-reviewer", sessionID };
      await assert.rejects(async () => before({ ...base, tool: "write", input: {} }), /read-only/);
      const event = { ...base, tool: "shell", input: { command: `touch ${dir}/x` } };
      await before(event);
      seen = { ...event.input, existed: existsSync(join(event.input.workdir, "app.js")) };
      return '{"verdict":"pass","findings":[]}';
    }],
  });
  await host.ready();
  await host.firePrompt("Edit");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => b + a;\n");
  await host.toolAfter("shell", { command: "npm test" }, { metadata: { exit: 0 } });
  await host.fireIdle();
  assert.ok(seen?.existed);
  assert.notEqual(seen.workdir, dir);
  assert.equal(seen.command, `touch ${seen.workdir}/x`);
  assert.equal(existsSync(seen.workdir), false, "copy removed after review");

  const own = { agent: "build", sessionID: host.root.id, tool: "shell", input: { command: `ls ${dir}` } };
  await host.hooks.tool["execute.before"](own);
  assert.equal(own.input.command, `ls ${dir}`, "builder calls are untouched");
  await assert.rejects(async () => host.hooks.tool["execute.before"]({ agent: "final-verify-reviewer", sessionID: "ses_other", tool: "shell", input: { command: "ls" } }), /unavailable/);
});

test("mode off still registers the reviewer agent that /verify uses", async (t) => {
  const { dir } = makeGitRepo(t);
  const host = createMockHost(t, { repoDir: dir, options: { mode: "off" } });
  await host.ready();
  assert.ok(host.agents.get("final-verify-reviewer"));
  assert.ok(host.commands.get("verify"));
});

test("sandbox mirrors tracked, modified, deleted, and untracked files but not ignored secrets", async (t) => {
  const { dir, git } = makeGitRepo(t, { ".gitignore": "node_modules\n.env\n", "gone.js": "1\n", "pkg/a.js": "1\n" });
  writeFileSync(join(dir, "app.js"), "changed\n");
  writeFileSync(join(dir, "new file.js"), "new\n");
  writeFileSync(join(dir, ".env"), "SECRET=1\n");
  writeFileSync(join(dir, "prod.env"), "SECRET=2\n");
  mkdirSync(join(dir, "node_modules/dep"), { recursive: true });
  writeFileSync(join(dir, "node_modules/dep/index.js"), "dep\n");
  symlinkSync("app.js", join(dir, "link.js"));
  rmSync(join(dir, "gone.js"));
  const status = () => git("status", "--short", "-uall").toString();
  const before = status();

  const box = await createSandbox(dir);
  const inBox = (...args) => execFileSync("git", ["-C", box.dir, ...args], { stdio: "pipe" }).toString();
  assert.equal(readFileSync(join(box.dir, "app.js"), "utf8"), "changed\n");
  assert.equal(readFileSync(join(box.dir, "new file.js"), "utf8"), "new\n");
  assert.equal(readFileSync(join(box.dir, "node_modules/dep/index.js"), "utf8"), "dep\n");
  for (const p of ["gone.js", ".env", "prod.env"]) assert.equal(existsSync(join(box.dir, p)), false, p);
  assert.equal(inBox("diff", "HEAD"), git("diff", "HEAD").toString());
  assert.equal(inBox("remote"), "");

  // Destructive use of the copy leaves the original alone.
  writeFileSync(join(box.dir, "app.js"), "reviewer\n");
  inBox("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "x");
  await box.remove();
  assert.equal(existsSync(box.dir), false);
  assert.equal(status(), before);
  assert.equal(readFileSync(join(dir, "app.js"), "utf8"), "changed\n");
});

test("sandbox works before the first commit", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["-C", dir, "init", "--quiet"]);
  writeFileSync(join(dir, "a.js"), "1\n");
  const box = await createSandbox(dir);
  assert.equal(readFileSync(join(box.dir, "a.js"), "utf8"), "1\n");
  await box.remove();
});

test("shell redirection maps workdirs and absolute paths without touching lookalikes", () => {
  const box = { root: "/private/tmp/repo", rootAliases: ["/tmp/repo"], dir: "/scratch/repo" };
  const run = (input, cwd = "/private/tmp/repo/pkg") => redirectShellInput(input, box, cwd);
  assert.equal(run({ command: "ls" }).workdir, "/scratch/repo/pkg");
  assert.equal(run({ command: "ls", workdir: ".." }).workdir, "/scratch/repo");
  assert.equal(run({ command: "ls", workdir: "/tmp/repo/src" }).workdir, "/scratch/repo/src");
  assert.equal(run({ command: "ls", workdir: "/elsewhere" }).workdir, "/elsewhere");
  assert.equal(
    run({ command: 'cat "/tmp/repo/a" /private/tmp/repo/b /tmp/repo-other/c /x/tmp/repo/d' }).command,
    'cat "/scratch/repo/a" /scratch/repo/b /tmp/repo-other/c /x/tmp/repo/d',
  );
});

test("untracked packet honors the total budget and withholds dotenv contents", (t) => {
  const { dir } = makeGitRepo(t);
  writeFileSync(join(dir, ".env.local"), "SECRET=hunter2\n");
  writeFileSync(join(dir, "a.js"), "A".repeat(50));
  writeFileSync(join(dir, "b.js"), "B".repeat(50));
  const text = readUntrackedContents(dir, [".env.local", "a.js", "b.js"], { maxFileChars: 1000, maxUntrackedTotalChars: 60 });
  assert.match(text, /AAAA/);
  assert.doesNotMatch(text, /BBBB|hunter2/);
  assert.match(text, /b\.js \(packet size limit/);
  assert.match(text, /\.env\.local \(possible secrets/);
});

test("contract refusal defers to a user who said not to run commands", () => {
  const text = formatContractRefusal({ problems: ["x"], codePaths: ["a.js"], suggestedChecks: ["npm test"], baseRef: "abc" });
  assert.match(text, /user's own instructions win/);
});

test("minChangedLines skips review of small edits only, and is off by default", async (t) => {
  const run = async (options, body, file = "app.js") => {
    const { dir } = makeGitRepo(t);
    const host = createMockHost(t, { repoDir: dir, options });
    await host.ready();
    await host.firePrompt("Edit");
    writeFileSync(join(dir, file), body);
    await host.toolAfter("shell", { command: "npm test" }, { metadata: { exit: 0 } });
    await host.fireIdle();
    return host.reviewerPrompts.length;
  };
  const small = "export const add = (a, b) => b + a;\n"; // 1 added + 1 deleted
  const big = "export const x = 1;\n".repeat(10);
  assert.equal(await run({}, small), 1);
  assert.equal(await run({ minChangedLines: 3 }, small), 0);
  assert.equal(await run({ minChangedLines: 2 }, small), 1);
  assert.equal(await run({ minChangedLines: 10 }, big, "new file.js"), 1);
  assert.equal(await run({ minChangedLines: 11 }, big, "new file.js"), 0);
});
