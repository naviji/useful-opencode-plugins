import { realpathSync } from "node:fs";
import { resolveConfig, parseModelRef, modelMatchesPatterns, isCodePath } from "./config.js";
import {
  resolveRepoRoot,
  getHeadSha,
  captureWorkingState,
  countChangedLines,
  readUntrackedContents,
  suggestProjectChecks,
} from "./git.js";
import {
  createEvidence,
  recordToolAfter,
  computeMechanicalProblems,
  checkDiffHygiene,
  formatChecksForPacket,
} from "./evidence.js";
import {
  parseReviewVerdict,
  formatContractRefusal,
  formatRepairPrompt,
  formatManualPassPrompt,
  formatManualFailurePrompt,
  formatReviewOnlyPrompt,
} from "./verdict.js";
import { createSandbox, redirectShellInput } from "./sandbox.js";
import { REVIEWER_SYSTEM_PROMPT, buildReviewTaskPrompt } from "./review-prompts.js";

const AGENT_ID = "final-verify-reviewer";
const SOURCE = "final-verify";

// Only "allow" and "deny" effects (never "ask") so the reviewer can NEVER block on a permission prompt.
// OpenCode evaluates rules in order, last matching rule wins. Catch-all deny first means anything
// not explicitly allowed below is denied immediately.
const REVIEWER_PERMISSIONS = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "shell", resource: "*", effect: "allow" },
  { action: "shell", resource: "git commit*", effect: "deny" },
  { action: "shell", resource: "git push*", effect: "deny" },
  { action: "shell", resource: "git reset*", effect: "deny" },
  { action: "shell", resource: "git checkout*", effect: "deny" },
  { action: "shell", resource: "git restore*", effect: "deny" },
  { action: "shell", resource: "git clean*", effect: "deny" },
  { action: "shell", resource: "git rebase*", effect: "deny" },
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "read", resource: "**/.env", effect: "deny" },
  { action: "read", resource: "**/.env.*", effect: "deny" },
];

const REVIEWER_TOOLS = new Set(["read", "grep", "glob", "shell"]);

/**
 * Always a fresh copy: OpenCode appends the user's global rules (often `allow *`) to an agent's
 * permissions array in place, which would otherwise also rewrite the rules passed to session.create.
 */
function reviewerPermissions({ root, sandbox } = {}) {
  const rules = REVIEWER_PERMISSIONS.map((rule) => ({ ...rule }));
  // The session may live in a subdirectory of the repository, or outside its realpath.
  if (root) rules.push({ action: "external_directory", resource: `${root}/*`, effect: "allow" });
  if (sandbox) rules.push({ action: "external_directory", resource: `${sandbox.dir}/*`, effect: "allow" });
  else if (root) rules.push({ action: "shell", resource: "*", effect: "deny" });
  return rules;
}

function makeCancelToken() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return {
    cancelled: false,
    promise,
    trigger() {
      if (!this.cancelled) {
        this.cancelled = true;
        resolve();
      }
    },
  };
}

function messageText(m) {
  if (!m || m.type !== "assistant" || !Array.isArray(m.content)) return "";
  return m.content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

/** Last assistant reply in session context (context ends with a trailing {type:"idle"} record). */
export function extractLastAssistantReply(messages) {
  if (!Array.isArray(messages)) return { text: "", error: null };
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.type !== "assistant") continue;
    if (m.error) return { text: messageText(m), error: m.error?.message ?? String(m.error) };
    return { text: messageText(m), error: null };
  }
  return { text: "", error: "no assistant message produced" };
}

function isReviewerSession(session, reviewerIds) {
  if (!session) return false;
  if (session.id && reviewerIds.has(session.id)) return true;
  return session.agent === AGENT_ID || session.metadata?.finalVerifyReviewer === true;
}

/** Other spellings of the repository root, such as a session opened through a symlink (/tmp on macOS). */
function rootAliases(root, directory) {
  // macOS exposes /private/tmp and /private/var as /tmp and /var; git reports the long form.
  const aliases = /^\/private\/(tmp|var)\//.test(root) ? [root.slice("/private".length)] : [];
  try {
    const real = realpathSync(directory);
    const suffix = real.slice(root.length);
    if (real.startsWith(root) && directory.endsWith(suffix)) aliases.push(directory.slice(0, directory.length - suffix.length));
  } catch {
    // directory vanished; the canonical root is enough
  }
  return aliases;
}

async function waitWithDeadline(promise, ms, token) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`review timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  try {
    const winner = await Promise.race([
      promise,
      timeout,
      token.promise.then(() => "cancelled"),
    ]);
    return winner === "cancelled" ? { cancelled: true } : { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Create a standalone (non-parented) read-only reviewer session so finishing it never sends a
 * <background-result> subagent report or wakes the builder session.
 */
async function runReviewerSessionOnce(ctx, { location, permissions, model, prompt, timeoutMs, token, activeReviewers, reviewerIds, onReviewerID }) {
  const createInput = {
    title: "final-verify: independent review",
    agent: AGENT_ID,
    location,
    permissions,
    metadata: { finalVerifyReviewer: true },
  };
  if (model) createInput.model = model;

  const created = await ctx.session.create(createInput);
  const reviewerID = created.id;
  reviewerIds.add(reviewerID);
  activeReviewers.add(reviewerID);
  onReviewerID?.(reviewerID);
  try {
    if (token.cancelled) return { cancelled: true, reviewerID };
    await ctx.session.prompt({ sessionID: reviewerID, text: prompt });
    const waited = await waitWithDeadline(ctx.session.wait({ sessionID: reviewerID }), timeoutMs, token);
    if (waited.cancelled || token.cancelled) {
      await ctx.session.interrupt({ sessionID: reviewerID, resume: false }).catch(() => {});
      return { cancelled: true, reviewerID };
    }
    if (!waited.ok) {
      await ctx.session.interrupt({ sessionID: reviewerID, resume: false }).catch(() => {});
      return { ok: false, error: waited.error, reviewerID };
    }
    const msgs = await ctx.session.context({ sessionID: reviewerID });
    const reply = extractLastAssistantReply(msgs);
    if (reply.error && !reply.text) {
      return { ok: false, error: `reviewer model error: ${reply.error}`, reviewerID };
    }
    return { ok: true, text: reply.text, reviewerID };
  } finally {
    activeReviewers.delete(reviewerID);
  }
}

async function runReviewer(ctx, { location, permissions, model, prompt, timeoutMs, retryTimeoutMs, token, activeReviewers, reviewerIds, onReviewerID }) {
  let first;
  try {
    first = await runReviewerSessionOnce(ctx, { location, permissions, model, prompt, timeoutMs, token, activeReviewers, reviewerIds, onReviewerID });
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
  if (!first.ok || first.cancelled) return first;

  const parsed = parseReviewVerdict(first.text);
  if (parsed.ok) {
    return { ok: true, verdict: parsed.verdict, reviewerID: first.reviewerID };
  }

  // One cheap formatting retry inside the same fresh reviewer context.
  if (token.cancelled) return { cancelled: true };
  try {
    const rid = first.reviewerID;
    await ctx.session.prompt({
      sessionID: rid,
      text: "Your previous reply was not a valid verdict JSON object. Reply now with ONLY the JSON object matching the required schema (verdict, summary, findings, limitations) and nothing else.",
    });
    const waited = await waitWithDeadline(ctx.session.wait({ sessionID: rid }), retryTimeoutMs, token);
    if (waited.cancelled || token.cancelled) {
      await ctx.session.interrupt({ sessionID: rid, resume: false }).catch(() => {});
      return { cancelled: true };
    }
    if (!waited.ok) return { ok: false, error: `retry failed: ${waited.error}` };
    const msgs = await ctx.session.context({ sessionID: rid });
    const second = parseReviewVerdict(extractLastAssistantReply(msgs).text);
    if (second.ok) return { ok: true, verdict: second.verdict, reviewerID: rid };
    return { ok: false, error: second.error || "invalid verdict JSON after retry" };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

export async function setupFinalVerify(ctx) {
  const config = resolveConfig(ctx.options ?? {});
  const states = new Map();
  const reviewerIds = new Set();
  const activeReviewers = new Set();
  const sandboxes = new Map(); // reviewer sessionID -> isolated copy its shell runs in
  const runReviewerMap = new Map(); // builder sessionID -> Set of reviewer IDs running for that builder
  const abort = new AbortController();
  let disposed = false;

  // Registered in every mode: /verify needs it even when mode is "off".
  await ctx.agent.transform((editor) => {
    editor.update(AGENT_ID, (agent) => {
      agent.description = "Read-only independent verification reviewer (final-verify)";
      agent.mode = "all";
      agent.hidden = true;
      agent.system = REVIEWER_SYSTEM_PROMPT;
      agent.steps = config.reviewerSteps;
      agent.permissions = reviewerPermissions();
    });
  });

  // Second layer under the permission rules: reviewers get four tools, and shell only ever runs in the copy.
  await ctx.tool.hook("execute.before", (event) => {
    if (event?.agent !== AGENT_ID && !reviewerIds.has(event?.sessionID)) return;
    if (!REVIEWER_TOOLS.has(event.tool)) throw new Error(`final-verify reviewers are read-only: ${event.tool} is not allowed`);
    if (event.tool !== "shell") return;
    const sandbox = sandboxes.get(event.sessionID);
    if (!sandbox) throw new Error("final-verify: shell is unavailable because no isolated copy of the repository exists");
    event.input = redirectShellInput(event.input ?? {}, sandbox, sandbox.cwd);
  });

  function getState(sessionID) {
    let s = states.get(sessionID);
    if (!s) {
      s = {
        sessionID,
        promptStartedAt: 0,
        promptText: "",
        taskHistory: [],
        lastModel: null,
        baselineCaptured: false,
        repoRoot: undefined,
        sessionBaseRef: null,
        promptStartDigest: null,
        promptStartFileHashes: null,
        evidence: createEvidence(),
        contractRefusals: 0,
        reviewCount: 0,
        repairCount: 0,
        stage: "idle", // idle | reviewing | repairing | done
        busy: false,
        interrupted: false,
        activeRunId: null,
        cancel: makeCancelToken(),
        lastOutcome: null,
        pendingWork: null,
      };
      states.set(sessionID, s);
    }
    return s;
  }

  async function ensureBaseline(s, sessionID, { refreshForPrompt = false } = {}) {
    if (!s.baselineCaptured || !s.lastModel || refreshForPrompt) {
      const session = await ctx.session.get({ sessionID }).catch(() => null);
      if (!s.baselineCaptured || refreshForPrompt) {
        const dir = session?.location?.directory ?? ctx.location?.directory ?? process.cwd();
        const root = resolveRepoRoot(dir);
        if (refreshForPrompt || !s.baselineCaptured) {
          if (root !== s.repoRoot || !s.baselineCaptured) {
            s.repoRoot = root;
            s.sessionBaseRef = root ? getHeadSha(root) : null;
          }
          if (root) {
            const st = captureWorkingState(root, s.sessionBaseRef);
            s.promptStartDigest = st.digest;
            s.promptStartFileHashes = st.fileHashes;
          } else {
            s.promptStartDigest = null;
            s.promptStartFileHashes = null;
          }
        }
        s.baselineCaptured = true;
      }
      const sessionModel = parseModelRef(session?.model);
      if (sessionModel && (!s.lastModel || refreshForPrompt)) s.lastModel = sessionModel;
    }
  }

  function cancelBuilderReview(builderID, s) {
    s.cancel?.trigger();
    const ids = runReviewerMap.get(builderID);
    if (ids) {
      for (const rid of ids) {
        void ctx.session.interrupt({ sessionID: rid, resume: false }).catch(() => {});
      }
    }
  }

  if (config.mode !== "off") {
    void (async () => {
      try {
        const stream = ctx.event.subscribe({
          types: ["session.execution.interrupted", "session.execution.failed", "session.deleted"],
          signal: abort.signal,
        });
        for await (const ev of stream) {
          if (disposed) break;
          const data = ev?.data;
          if (!data?.sessionID) continue;
          if (ev.type === "session.deleted") {
            states.delete(data.sessionID);
            continue;
          }
          if (reviewerIds.has(data.sessionID)) continue;
          const s = getState(data.sessionID);
          if (ev.type === "session.execution.interrupted" || ev.type === "session.execution.failed") {
            s.interrupted = true;
            cancelBuilderReview(data.sessionID, s);
          }
        }
      } catch {
        // subscription closed on abort/dispose
      }
    })();

    await ctx.session.hook("context", (event) => {
      if (disposed || !event?.sessionID || !event?.model) return;
      const ref = parseModelRef(event.model);
      if (ref && !reviewerIds.has(event.sessionID)) getState(event.sessionID).lastModel = ref;
    });

    await ctx.session.hook("prompt", async (event) => {
      try {
        if (disposed || !event?.sessionID || reviewerIds.has(event.sessionID)) return;
        const s = getState(event.sessionID);
        if (s.busy) cancelBuilderReview(event.sessionID, s);
        s.interrupted = false;
        const text = typeof event.prompt?.text === "string" ? event.prompt.text : "";
        s.promptText = text;
        if (text.trim()) {
          s.taskHistory.push(text.slice(0, 8000));
          if (s.taskHistory.length > 5) s.taskHistory.shift();
        }
        s.evidence = createEvidence();
        s.contractRefusals = 0;
        s.reviewCount = 0;
        s.repairCount = 0;
        s.stage = "idle";
        s.promptStartedAt = Date.now();
        // Snapshot working tree BEFORE this prompt's tools run so prompt-scoped changes are exact.
        await ensureBaseline(s, event.sessionID, { refreshForPrompt: true });
      } catch {
        // never block prompt admission
      }
    });

    await ctx.tool.hook("execute.after", (event) => {
      try {
        if (disposed || !event?.sessionID || reviewerIds.has(event.sessionID)) return;
        recordToolAfter(getState(event.sessionID).evidence, event, Date.now());
      } catch {
        // never interfere with tool results
      }
    });

    await ctx.session.hook("experimental.idle", async (event) => {
      try {
        if (disposed || config.mode !== "auto") return;
        const sessionID = event?.sessionID;
        if (!sessionID || reviewerIds.has(sessionID)) return;
        const s = getState(sessionID);
        if (s.busy || s.interrupted) return;
        if (Array.isArray(event.background) && event.background.some((b) => b && b.sessionID === sessionID)) return;

        const session = await ctx.session.get({ sessionID }).catch(() => null);
        if (!session || session.parentID || isReviewerSession(session, reviewerIds)) return;
        if (!s.lastModel && session.model) s.lastModel = parseModelRef(session.model);
        const model = s.lastModel ?? parseModelRef(session.model);
        if (!modelMatchesPatterns(model, config.models)) return;

        await ensureBaseline(s, sessionID);
        if (!s.repoRoot) return;

        // A repair pass that just finished must NEVER trigger another review or mechanical loop.
        if (s.stage === "repairing" || s.stage === "done") {
          s.stage = "done";
          return;
        }

        const current = captureWorkingState(s.repoRoot, s.sessionBaseRef);
        const changedThisSet = new Set();
        if (s.promptStartFileHashes) {
          const allPaths = new Set([...Object.keys(current.fileHashes), ...Object.keys(s.promptStartFileHashes)]);
          for (const p of allPaths) {
            const curHas = Object.hasOwn(current.fileHashes, p);
            const prevHas = Object.hasOwn(s.promptStartFileHashes, p);
            if (curHas !== prevHas || (curHas && current.fileHashes[p] !== s.promptStartFileHashes[p])) {
              changedThisSet.add(p);
            }
          }
        } else if (s.evidence.editCalls > 0 || current.digest !== s.promptStartDigest) {
          for (const p of current.changedPaths) changedThisSet.add(p);
        }
        const codeChangedPaths = current.changedPaths.filter((p) => changedThisSet.has(p) && isCodePath(p, config));
        // Pure Q&A or docs/config-only edits (or pre-existing dirt from earlier turns) never trigger verification.
        if (codeChangedPaths.length === 0) return;

        const hygiene = checkDiffHygiene(current.diffText, current.untracked);
        const mech = computeMechanicalProblems(s.evidence, {
          codeChanged: codeChangedPaths.length > 0,
          hygieneProblems: hygiene,
        });

        // End-of-build contract: at most one mechanical finish refusal per prompt cycle, before review.
        if (s.contractRefusals < config.maxContractRefusals && mech.length > 0 && s.reviewCount === 0 && s.repairCount === 0) {
          s.contractRefusals += 1;
          await ctx.session.synthetic({
            sessionID,
            text: formatContractRefusal({
              problems: mech,
              codePaths: codeChangedPaths,
              suggestedChecks: suggestProjectChecks(s.repoRoot),
              baseRef: current.baseRef,
            }),
            metadata: { source: SOURCE, kind: "contract-refusal" },
          });
          return;
        }

        // Fresh-context independent review: at most one per prompt cycle.
        if (s.reviewCount >= 1 || s.repairCount > 0) return;
        if (
          config.minChangedLines > 0
          && current.baseRef
          && countChangedLines(s.repoRoot, current.baseRef, codeChangedPaths, current.untracked) < config.minChangedLines
        ) return;
        s.reviewCount += 1;

        const builderMsgs = await ctx.session.context({ sessionID }).catch(() => []);
        current.builderSummary = extractLastAssistantReply(builderMsgs).text;

        await handleReviewAndDecide(s, session, { manual: false, focusText: "", current });
      } catch (error) {
        console.error(`[final-verify] idle handler error: ${String(error?.message ?? error)}`);
      }
    });
  }

  async function handleReviewAndDecide(s, session, { manual, focusText, current }) {
    const builderID = s.sessionID;
    const runId = {};
    s.activeRunId = runId;
    s.stage = "reviewing";
    s.busy = true;
    const token = makeCancelToken();
    s.cancel = token;

    const suggestedChecks = suggestProjectChecks(current.root);
    const taskPrompt = buildReviewTaskPrompt({
      root: current.root,
      baseRef: current.baseRef,
      statusShort: current.statusShort,
      diffText: current.diffText,
      untrackedBlock: readUntrackedContents(current.root, current.untracked, config),
      changedPaths: current.changedPaths,
      codeChangedPaths: current.changedPaths.filter((p) => isCodePath(p, config)),
      taskHistory: s.taskHistory,
      builderSummary: current.builderSummary ?? "",
      checksSummary: formatChecksForPacket(s.evidence),
      mechanicalProblems: computeMechanicalProblems(s.evidence, {
        codeChanged: current.changedPaths.some((p) => isCodePath(p, config)),
        hygieneProblems: checkDiffHygiene(current.diffText, current.untracked),
      }),
      manualFocus: focusText || "",
      diffLimitReached: current.diffText.length > config.maxDiffChars,
      maxDiffChars: config.maxDiffChars,
    });

    const myReviewers = new Set();
    runReviewerMap.set(builderID, myReviewers);

    let sandbox = null;
    const myReviewerIds = [];
    let result = "cancelled";
    try {
      // Same location as the builder: OpenCode scopes plugin hooks and agents to a location.
      const location = session?.location ?? { directory: ctx.location?.directory ?? current.root };
      try {
        sandbox = await createSandbox(current.root);
        sandbox.cwd = location.directory;
        sandbox.rootAliases = rootAliases(current.root, location.directory);
      } catch (error) {
        console.error(`[final-verify] no isolated copy, reviewing without shell: ${String(error?.message ?? error)}`);
      }
      if (disposed || token.cancelled) return;
      const reviewModel = config.reviewModel ?? s.lastModel ?? parseModelRef(session?.model) ?? null;
      const review = await runReviewer(ctx, {
        location,
        permissions: reviewerPermissions({ root: current.root, sandbox }),
        model: reviewModel,
        prompt: taskPrompt,
        timeoutMs: config.reviewTimeoutMs,
        retryTimeoutMs: config.retryTimeoutMs,
        token,
        activeReviewers: {
          add(rid) { myReviewers.add(rid); activeReviewers.add(rid); },
          delete(rid) { myReviewers.delete(rid); activeReviewers.delete(rid); },
        },
        reviewerIds,
        onReviewerID: (rid) => {
          s.activeReviewerID = rid;
          myReviewerIds.push(rid);
          if (sandbox) sandboxes.set(rid, sandbox);
        },
      });

      if (!review.cancelled) result = review.ok ? review.verdict.verdict : "error";

      // Never act on a cancelled, superseded, interrupted, or disposed run.
      if (disposed || token.cancelled || review.cancelled || s.interrupted || s.activeRunId !== runId) return;

      if (review.ok && review.verdict.verdict === "pass") {
        s.stage = "done";
        s.lastOutcome = { verdict: "pass", summary: review.verdict.summary, manual, at: Date.now() };
        if (manual) {
          await ctx.session.synthetic({
            sessionID: builderID,
            text: formatManualPassPrompt({ verdict: review.verdict }),
            metadata: { source: SOURCE, kind: "manual-pass" },
          });
        }
        return;
      }

      if (review.ok && review.verdict.verdict === "needs-fix") {
        s.lastOutcome = { verdict: "needs-fix", summary: review.verdict.summary, manual, at: Date.now() };
        if (s.repairCount < config.maxRepairs) {
          s.repairCount += 1;
          s.stage = "repairing";
          await ctx.session.synthetic({
            sessionID: builderID,
            text: formatRepairPrompt({
              verdict: review.verdict,
              suggestedChecks: suggestedChecks,
              baseRef: current.baseRef,
            }),
            metadata: { source: SOURCE, kind: "repair" },
          });
        } else {
          s.stage = "done";
          if (manual) {
            await ctx.session.synthetic({
              sessionID: builderID,
              text: formatReviewOnlyPrompt({ verdict: review.verdict, baseRef: current.baseRef }),
              metadata: { source: SOURCE, kind: "manual-report-only" },
            });
          }
        }
        return;
      }

      // Review infrastructure error -> fail open (never trap the user).
      s.stage = "done";
      s.lastOutcome = { verdict: "error", error: review.error, manual, at: Date.now() };
      console.error(`[final-verify] independent review skipped: ${review.error}`);
      if (manual) {
        await ctx.session.synthetic({
          sessionID: builderID,
          text: formatManualFailurePrompt({ error: review.error ?? "unknown error" }),
          metadata: { source: SOURCE, kind: "manual-error" },
        });
      }
    } catch (error) {
      if (s.activeRunId === runId) {
        s.stage = "done";
        console.error(`[final-verify] review loop error: ${String(error?.message ?? error)}`);
        if (manual && !disposed && !token.cancelled) {
          await ctx.session.synthetic({
            sessionID: builderID,
            text: formatManualFailurePrompt({ error: String(error?.message ?? error) }),
            metadata: { source: SOURCE, kind: "manual-error" },
          }).catch(() => {});
        }
      }
    } finally {
      for (const rid of myReviewerIds) {
        sandboxes.delete(rid);
        await ctx.session.update({ sessionID: rid, archived: true, title: `final-verify review: ${result}` }).catch(() => {});
      }
      await sandbox?.remove();
      if (runReviewerMap.get(builderID) === myReviewers) runReviewerMap.delete(builderID);
      s.activeReviewerID = null;
      if (s.activeRunId === runId) {
        s.busy = false;
        if (s.stage === "reviewing") s.stage = "idle";
      }
    }
  }

  await ctx.command.transform((editor) => {
    editor.add({
      name: "verify",
      description: "Independent read-only verification review of current changes (with one bounded repair pass). Optional focus text.",
      execute: async ({ sessionID, prompt }) => {
        try {
          if (disposed || !sessionID || reviewerIds.has(sessionID)) return;
          const s = getState(sessionID);
          if (s.busy) {
            console.error("[final-verify] /verify ignored: a review is already running for this session.");
            return;
          }
          const session = await ctx.session.get({ sessionID }).catch(() => null);
          if (!session || isReviewerSession(session, reviewerIds)) return;

          const focusText = typeof prompt?.text === "string" ? prompt.text.trim() : "";
          s.interrupted = false;
          s.contractRefusals = config.maxContractRefusals; // manual /verify skips mechanical nagging and reviews directly
          s.repairCount = 0;
          s.stage = "idle";
          s.reviewCount = 1; // auto mode won't start a second review for this prompt cycle

          const work = (async () => {
            await ensureBaseline(s, sessionID);
            const root = s.repoRoot;
            if (!root) {
              await ctx.session.synthetic({
                sessionID,
                text: "[final-verify] /verify was run, but this directory is not inside a git repository, so no diff could be assembled. Tell the user in one sentence and stop.",
                metadata: { source: SOURCE, kind: "manual-no-git" },
              });
              return;
            }
            const current = captureWorkingState(root, s.sessionBaseRef);
            if (current.changedPaths.length === 0) {
              await ctx.session.synthetic({
                sessionID,
                text: "[final-verify] /verify found no file changes (tracked or untracked) relative to baseline. Tell the user in one short sentence that there are no changes to review, then stop.",
                metadata: { source: SOURCE, kind: "manual-no-changes" },
              });
              return;
            }
            const builderMsgs = await ctx.session.context({ sessionID }).catch(() => []);
            current.builderSummary = extractLastAssistantReply(builderMsgs).text;
            if (!s.taskHistory.length) {
              for (const m of builderMsgs.filter((m) => m?.type === "user").slice(-4)) {
                if (typeof m.text === "string" && m.text.trim()) s.taskHistory.push(m.text.slice(0, 8000));
              }
            }
            await handleReviewAndDecide(s, session, { manual: true, focusText, current });
          })();
          s.pendingWork = work;
          void work.catch((error) => {
            s.busy = false;
            s.stage = "done";
            console.error(`[final-verify] /verify failed: ${String(error?.message ?? error)}`);
          });
        } catch (error) {
          console.error(`[final-verify] /verify command error: ${String(error?.message ?? error)}`);
        }
      },
    });
  });

  const cleanup = async () => {
    disposed = true;
    abort.abort();
    for (const ids of runReviewerMap.values()) {
      for (const rid of ids) {
        void ctx.session.interrupt({ sessionID: rid, resume: false }).catch(() => {});
      }
    }
    for (const rid of activeReviewers) {
      void ctx.session.interrupt({ sessionID: rid, resume: false }).catch(() => {});
    }
    await Promise.all([...new Set(sandboxes.values())].map((sandbox) => sandbox.remove()));
  };
  // Non-enumerable test handle (OpenCode ignores properties on the cleanup function).
  Object.defineProperty(cleanup, "_test", {
    value: { states, reviewerIds, activeReviewers, get config() { return config; } },
  });
  return cleanup;
}
