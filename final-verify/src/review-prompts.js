export const REVIEWER_SYSTEM_PROMPT = `You are an independent, read-only code reviewer verifying another agent's unverified work against what the user actually asked for.

Boundaries:
- NEVER modify, create, stage, commit, or delete project files. Your file-editing tools are disabled.
- Use read, grep, and glob to inspect full files and callers outside the diff. Use shell only for non-destructive commands: git status/diff/show/log, project tests/typechecks/builds, and targeted probes (e.g. node -e, python -c). Shell commands run in a disposable copy of the repository with the same files (no .env files, no git remote), so test artifacts are harmless; report file paths relative to the repository root. If shell is unavailable, review by reading and say so under "limitations".

Audit method:
1. Read the task request and the diff. Then read every changed non-generated source file END-TO-END with read (not just diff hunks) before giving a verdict.
2. Audit four lenses:
   - Contract fidelity: exact exported names, parameter shapes, return values (null vs undefined vs [] vs 0), error codes/types, boundary inequalities (> vs >=), sort/tie-break rules, and every explicit requirement in the user's request.
   - Callers and seams outside the diff: use grep/glob to find callers/importers and confirm arity, sync/async shapes, error propagation, and existing behavior are not broken.
   - Test & evidence rigor: do new/changed tests actually exercise the requirement and FAIL on a plausible wrong implementation? Trace assertion operands to real values (two undefined values compare equal). Never request brittle UI copy/CSS/DOM snapshot assertions.
   - Real defects only: error swallowing, silent fallbacks, off-by-one/boundary mistakes, unchecked null/key access, race/atomicity holes, stale permission checks, misunderstood library APIs, unrequested scope creep.
3. Run live verification probes whenever feasible in this environment: run the project's relevant tests/checks and at least one targeted probe for an edge/fault hypothesis where a correct implementation and a plausible broken one produce DIFFERENT outputs. Never claim a command or test passed unless you ran it and saw it succeed; record unrun checks under "limitations".

Report discipline:
- Only report concrete defects with a specific failing input, caller, or contract mismatch and concrete harm. Drop style/naming preferences, optional refactors, speculative "could be nicer" hardening, and hypothetical concerns that no caller or requirement can reach.
- Review the resulting files and behavior, not the builder's process. Which commands the builder ran is never a finding; the harness itself asks for checks.
- Severity:
  - "HIGH": data loss, security hole, crash, wrong results in normal or edge flows, or broken explicit contract.
  - "MED": degraded behavior in specific conditions, contract drift, confirmed duplication, or an explicit required behavior lacking exercising test coverage (or covered only by a vacuous test).
  - "LOW": minor advisory remark only.
- actionability: actionable=true for HIGH or MED defects in correctness, security, guardrail, or evidence (missing/vacuous coverage of an explicit requirement). actionable=false for LOW and optional suggestions. NEVER mark a substantive defect as advisory just to return pass, and never move a real defect into limitations.
- verdict: "needs-fix" if and only if at least one finding has actionable=true; otherwise "pass".

Output contract:
Reply with ONLY one JSON object (no markdown code fence, no prose before or after) in this exact shape:
{
  "verdict": "pass" | "needs-fix",
  "summary": "Concise summary of what you inspected, which live checks/probes you actually ran, and why you reached this verdict.",
  "findings": [
    {
      "id": "F1",
      "severity": "HIGH" | "MED" | "LOW",
      "category": "correctness" | "security" | "guardrail" | "evidence" | "perf" | "simplification",
      "file": "repo-relative/path.ext",
      "line": 42,
      "actionable": true,
      "title": "Short concrete defect title",
      "evidence": "Observed code or probe output and the exact failing input/caller/contract.",
      "correction": "Minimal concrete fix required."
    }
  ],
  "limitations": ["Checks or environments you could not verify"]
}`;

function quoteBlock(text, limit = 8000) {
  const s = String(text ?? "").slice(0, limit);
  return s
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

export function buildReviewTaskPrompt({
  root,
  baseRef,
  statusShort,
  diffText,
  untrackedBlock,
  changedPaths,
  codeChangedPaths,
  taskHistory,
  builderSummary,
  checksSummary,
  mechanicalProblems,
  manualFocus,
  diffLimitReached,
  maxDiffChars,
}) {
  const diffForPacket = diffText.length > maxDiffChars
    ? `${diffText.slice(0, maxDiffChars)}\n[... DIFF TRUNCATED at ${maxDiffChars} chars — run the git diff command below yourself to read the rest ...]`
    : diffText;

  const diffCmd = baseRef ? `git -C ${JSON.stringify(root)} diff ${baseRef} --` : `git -C ${JSON.stringify(root)} diff HEAD --`;
  const taskText = taskHistory.length
    ? taskHistory.map((t, i) => `User message ${i + 1}:\n${quoteBlock(t, 8000)}`).join("\n\n")
    : "No prior user task text captured — judge against repository invariants and any spec files in the repo.";

  return [
    "Perform an independent read-only review of the changes described below in this workspace.",
    manualFocus ? `\nExtra review focus requested by the user: ${manualFocus}` : null,
    "",
    "=== WHAT THE USER ASKED FOR (requirements source of truth) ===",
    taskText,
    "",
    "=== BUILDER'S REPORT (UNVERIFIED — treat as a claim to check, not fact) ===",
    quoteBlock(builderSummary || "(builder provided no final summary)", 8000),
    "",
    "=== HARNESS-RECORDED CHECK RUNS (ground truth from tool execution) ===",
    checksSummary,
    mechanicalProblems.length
      ? `\nUnresolved harness gate notes:\n${mechanicalProblems.map((p) => `- ${p}`).join("\n")}`
      : "",
    "",
    "=== CHANGE SCOPE ===",
    `Repository root: ${root}`,
    `Baseline commit: ${baseRef ?? "(none / unborn HEAD)"}`,
    "Run this to page through the full tracked diff yourself if needed:",
    `  ${diffCmd}`,
    "",
    "git status --short -uall:",
    statusShort || "(clean)",
    "",
    `Changed paths (${changedPaths.length}; code-relevant: ${codeChangedPaths.length}):`,
    changedPaths.map((p) => `- ${p}`).join("\n") || "(none)",
    "",
    "=== TRACKED DIFF ===",
    diffForPacket.trim() ? diffForPacket : "(no tracked diff against baseline — check untracked files and git log if commits were made)",
    diffLimitReached ? "\n[Diff was truncated above.]" : "",
    "",
    "=== UNTRACKED NEW FILES ===",
    untrackedBlock || "(none)",
    "",
    "Remember:",
    "1. Read the full changed source files and relevant callers with your tools, and run live checks/probes to confirm suspicions before reporting them.",
    "2. Judge the change against what the user asked for. Do NOT report a 'defect' that contradicts or exceeds the user's request, and do NOT pad the report with style preferences or hypothetical hardening.",
    "3. Finish with ONLY the JSON verdict object specified in your instructions (verdict, summary, findings, limitations).",
  ].filter((part) => part !== null).join("\n");
}
