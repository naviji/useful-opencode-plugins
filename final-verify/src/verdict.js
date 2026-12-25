const CUT_MARK = " [... cut ...]";
const CATEGORIES = new Set(["correctness", "security", "guardrail", "evidence", "perf", "simplification", "style"]);

export function clipText(text, max) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  const slice = s.slice(0, Math.max(0, max - CUT_MARK.length));
  return slice.replace(/[\ud800-\udbff]$/, "") + CUT_MARK;
}

function scanBalancedObject(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function extractJsonObject(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw);
  const candidates = [];
  if (fence) candidates.push(fence[1]);
  candidates.push(raw);

  for (const candidate of candidates) {
    let checked = 0;
    for (let i = 0; i < candidate.length && checked < 500; i += 1) {
      if (candidate[i] !== "{") continue;
      checked += 1;
      const slice = scanBalancedObject(candidate, i);
      if (!slice) continue;
      for (const attempt of [slice, slice.replace(/,\s*([}\]])/g, "$1")]) {
        try {
          const parsed = JSON.parse(attempt);
          if (isPlainObject(parsed) && ("verdict" in parsed || "findings" in parsed)) return parsed;
        } catch {
          // try next cleanup / candidate
        }
      }
    }
  }
  return null;
}

function normalizeSeverity(raw, actionable) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (["high", "blocking", "critical"].includes(s)) return "HIGH";
  if (["med", "medium", "minor"].includes(s)) return "MED";
  if (["low", "advisory", "nit", "nitpick"].includes(s)) return "LOW";
  return actionable === false ? "LOW" : "MED";
}

export function parseReviewVerdict(text) {
  const obj = extractJsonObject(text);
  if (!obj) return { ok: false, error: "reviewer reply contained no parseable JSON verdict object" };

  const rawVerdict = String(obj.verdict ?? "").trim().toLowerCase();
  const hasFindingsArray = Array.isArray(obj.findings);
  if (!rawVerdict && !hasFindingsArray) {
    return { ok: false, error: "JSON object had neither verdict nor findings" };
  }

  const findings = [];
  const list = hasFindingsArray ? obj.findings.slice(0, 50) : [];
  for (const f of list) {
    if (!isPlainObject(f)) continue;
    const severity = normalizeSeverity(f.severity, f.actionable);
    let category = String(f.category ?? "correctness").toLowerCase().trim();
    if (!CATEGORIES.has(category)) category = "correctness";
    const actionable = category === "style"
      ? false
      : severity === "HIGH" ? true : severity === "LOW" ? false : f.actionable !== false;
    const file = clipText(String(f.file ?? f.path ?? ""), 300);
    const line = Number.isSafeInteger(Number(f.line)) && Number(f.line) > 0 ? Number(f.line) : null;
    findings.push({
      id: clipText(String(f.id ?? `F${findings.length + 1}`), 40),
      severity,
      category,
      file,
      line,
      actionable,
      title: clipText(String(f.title ?? f.summary ?? f.name ?? "Untitled finding").trim() || "Untitled finding", 400),
      evidence: clipText(String(f.evidence ?? f.detail ?? f.description ?? f.harm ?? "").trim(), 2000),
      correction: clipText(String(f.correction ?? f.fix ?? f.suggestion ?? f.remedy ?? "").trim(), 1500),
    });
  }

  const summary = clipText(String(obj.summary ?? obj.message ?? "").trim(), 2500);
  const limitations = Array.isArray(obj.limitations)
    ? obj.limitations.slice(0, 10).map((l) => clipText(String(l), 600))
    : [];

  const actionableFindings = findings.filter((f) => f.actionable);
  let verdict = actionableFindings.length > 0 ? "needs-fix" : "pass";

  // Reviewer explicitly said needs-fix with no itemized findings: keep its summary actionable.
  if (verdict === "pass" && rawVerdict === "needs-fix" && findings.length === 0 && summary) {
    findings.push({
      id: "F1",
      severity: "MED",
      category: "correctness",
      file: "",
      line: null,
      actionable: true,
      title: clipText(summary, 300),
      evidence: clipText(summary, 1500),
      correction: "Check whether this reported issue is real in the code and fix the root cause if it is.",
    });
    verdict = "needs-fix";
  }

  return { ok: true, verdict: { verdict, summary, findings, limitations } };
}

export function selectFindingsForRepair(verdict, maxCount = 8, maxChars = 11_000) {
  const actionable = verdict.findings
    .filter((f) => f.actionable)
    .map((f, idx) => ({ ...f, _idx: idx }))
    .sort((a, b) => {
      const rank = (s) => (s === "HIGH" ? 0 : 1);
      return rank(a.severity) - rank(b.severity) || a._idx - b._idx;
    });
  const selected = actionable.slice(0, maxCount);
  const omitted = actionable.length - selected.length;
  if (selected.length === 0) return { selected: [], omitted: 0 };

  const renderItem = (f, i, scale) => {
    const ev = clipText(f.evidence, Math.max(300, Math.floor(1600 * scale)));
    const cor = clipText(f.correction, Math.max(200, Math.floor(1100 * scale)));
    const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "(location not specified)";
    const parts = [
      `${i + 1}. [${f.severity}] ${f.title} — ${loc}`,
    ];
    if (ev) parts.push(`   Evidence: ${ev.replace(/\s*\n\s*/g, " ")}`);
    if (cor) parts.push(`   Suggested fix: ${cor.replace(/\s*\n\s*/g, " ")}`);
    return parts.join("\n");
  };

  let scale = 1;
  let rendered = selected.map((f, i) => renderItem(f, i, scale));
  let joined = rendered.join("\n");
  for (let attempt = 0; attempt < 6 && joined.length > maxChars; attempt += 1) {
    scale *= (maxChars / joined.length) * 0.9;
    rendered = selected.map((f, i) => renderItem(f, i, scale));
    joined = rendered.join("\n");
  }
  return { selected: rendered, omitted };
}

export function formatContractRefusal({ problems, codePaths, suggestedChecks, baseRef }) {
  const paths = codePaths.slice(0, 20).map((p) => `- ${p}`).join("\n");
  const extraPaths = codePaths.length > 20 ? `\n... and ${codePaths.length - 20} more` : "";
  const checkHint = suggestedChecks.length
    ? `Project checks available here: ${suggestedChecks.map((c) => `\`${c}\``).join(", ")} (run the ones relevant to your change; you may also run a more targeted test command).`
    : "Run the project's relevant test / typecheck / build command(s) for the files you changed.";

  return [
    "[final-verify: pre-finish check] Your turn is about to end, but deterministic checks found unresolved verification gaps:",
    ...problems.map((p) => `- ${p}`),
    "",
    "Files changed:",
    `${paths}${extraPaths}`,
    "",
    "Do this now, then finish:",
    `1. ${checkHint} Make sure at least one relevant check runs AFTER your last edit and passes. If a check fails, fix the root cause (never weaken existing tests or assertions to force a pass).`,
    "   The user's own instructions win: if they told you not to run commands, run none, skip step 3's command too, and say so in the report.",
    "2. If no automated check can run in this environment, run whatever partial verification IS possible and state the exact concrete reason no automated check ran.",
    `3. Read your actual patch (\`git diff${baseRef ? ` ${baseRef}` : ""}\`, not just \`--stat\`/\`--name-only\`; it omits untracked new files, so read those directly) and confirm every part of the request is implemented and nothing stray is left behind.`,
    "4. End with a short structured report:",
    "   - Requirements → changes: <each requested behavior and where you implemented it>",
    "   - Verification: <exact commands you ran after your last edit and their observed results>",
    "   - Unverified / caveats: <what remains unverified and why, or \"none\">",
  ].join("\n");
}

export function formatRepairPrompt({ verdict, suggestedChecks, baseRef }) {
  const { selected, omitted } = selectFindingsForRepair(verdict);
  const lines = [
    "[final-verify: independent review — needs-fix] A fresh-context, read-only reviewer inspected your changes and reported blocking issues.",
  ];
  if (verdict.summary) lines.push(`Reviewer summary: ${verdict.summary}`);
  lines.push("", "Findings to answer:", ...selected.map((s, i) => s.replace(/^\d+\./, `${i + 1}.`)));
  if (omitted > 0) lines.push(`(${omitted} additional lower-priority actionable finding(s) omitted — see above for the main ones.)`);
  if (verdict.limitations.length) {
    lines.push("", `Reviewer limitations (checks it could not run): ${verdict.limitations.join("; ")}`);
  }
  lines.push(
    "",
    "Instructions:",
    "1. Check each finding against the user's actual request and the real code before editing. Fix the ones that are correct, at the root cause and with minimal, scoped edits. Leave code that already meets the requirements alone — do not add unrequested features, speculative hardening, or unrelated refactors.",
    "2. Never weaken existing tests/assertions or add brittle UI text/CSS assertions just to close a finding. When you add a test for a finding, make sure it would fail on the broken code.",
    `3. Re-run the relevant verification commands after your edits and confirm they pass${suggestedChecks.length ? ` (project checks include: ${suggestedChecks.map((c) => `\`${c}\``).join(", ")})` : ""}. Also check \`git diff --check\`.`,
    "4. For any finding you reject as incorrect, state its number and give concrete evidence: EITHER an exact quote (at least 8 characters) from the user's request that contradicts it, OR `relative/path:line: <verbatim line text>` from the repository that disproves it. Do not reject with a bare assertion.",
    "5. Finish with a brief structured report:",
    "   - Fixed: <finding numbers and what changed>",
    "   - Rejected: <finding numbers with exact quote or path:line evidence, or \"none\">",
    "   - Verification: <exact commands run after your edits and their results>",
    "   - Remaining caveats: <anything still unfixed or unverified, or \"none\">",
    `Note: this is the single bounded repair pass${baseRef ? ` (base ${baseRef.slice(0, 12)})` : ""}. No further review round will be triggered automatically — report honestly if something could not be resolved.`,
  );
  return lines.join("\n");
}

export function formatManualPassPrompt({ verdict }) {
  const advisory = verdict.findings.filter((f) => !f.actionable).length;
  const lines = [
    "[final-verify: independent review — pass] The fresh-context read-only reviewer found no blocking issues. Do not edit any files.",
    verdict.summary ? `Reviewer summary: ${verdict.summary}` : null,
    advisory > 0 ? `Reviewer also listed ${advisory} non-blocking/advisory note(s).` : null,
    verdict.limitations.length ? `Reviewer limitations: ${verdict.limitations.join("; ")}` : null,
    "Briefly tell the user that the independent verification review passed (2–4 short bullets, mentioning any verification limitations above if relevant), then stop.",
  ].filter(Boolean);
  return lines.join("\n");
}

export function formatManualFailurePrompt({ error }) {
  return [
    "[final-verify: independent review — incomplete] An independent read-only review was requested, but the reviewer run did not produce a usable verdict.",
    `Reason: ${clipText(error, 600)}`,
    "Do not make code edits in response to this. Briefly inform the user that the requested verification review could not complete (include the short reason) and suggest re-running /verify, then stop.",
  ].join("\n");
}

export function formatReviewOnlyPrompt({ verdict, baseRef }) {
  const { selected, omitted } = selectFindingsForRepair(verdict);
  const lines = [
    "[final-verify: independent review — findings (report-only mode)] The fresh-context read-only reviewer reported blocking issues. Do NOT edit any files.",
    verdict.summary ? `Reviewer summary: ${verdict.summary}` : null,
    "",
    "Findings:",
    ...selected.map((s, i) => s.replace(/^\d+\./, `${i + 1}.`)),
    omitted > 0 ? `(${omitted} additional finding(s) omitted.)` : null,
    "",
    `Summarize these review findings clearly for the user in your reply so they can decide what to fix${baseRef ? ` (reviewed against base ${baseRef.slice(0, 12)})` : ""}. Do not modify files and do not start implementing fixes yourself.`,
  ];
  return lines.filter((l) => l !== null).join("\n");
}
