export const EDIT_TOOLS = new Set(["edit", "write", "patch", "multiedit", "apply_patch"]);
export const SHELL_TOOLS = new Set(["shell", "bash"]);

const TEST_RE = /\b(npm\s+(?:run\s+)?test\b|npm\s+t\b|pnpm\s+(?:run\s+)?test\b|yarn\s+(?:run\s+)?test\b|bun\s+test\b|vitest\b|jest\b|mocha\b|node\s+--test\b|pytest\b|python[0-9.]*\s+-m\s+(?:pytest|unittest)\b|go\s+test\b|cargo\s+(?:test|nextest)\b|mix\s+test\b|rspec\b|phpunit\b|deno\s+test\b|mvn\s+(?:.*\s)?test\b|gradle[w]?\s+.*\btest\b|ctest\b|make\s+test\b)/i;

const INLINE_SCRIPT_RE = /\b(?:node|bun)\s+(?:-e\b|--eval\b)|\bpython[0-9.]*\s+-c\b/;

const TYPECHECK_RE = /(\btsc\b(?!\s+--version)|\bvue-tsc\b|\bpyright\b|\bmypy\b|\bmix\s+compile\b|\bcargo\s+check\b|\bgo\s+vet\b)/i;

const BUILD_LINT_RE = /\b(npm\s+run\s+(?:build|lint|typecheck|check)\b|pnpm\s+(?:run\s+)?(?:build|lint|typecheck)\b|yarn\s+(?:run\s+)?(?:build|lint|typecheck)\b|cargo\s+(?:build|clippy)\b|eslint\b|ruff\s+check\b|make\b|cmake\s+--build\b|go\s+build\b|tsc\b)/i;

const SHELL_WRITE_RE = /(?:[^=<>])>>?\s*\S|\bsed\s+(?:-[a-zA-Z]*i[a-zA-Z]*)\b|\bperl\s+-[a-zA-Z]*pi[a-zA-Z]*\b|\btee\s+(?!.*\|\s*head\b)\S|\bapply_patch\b|\bgit\s+apply\b|\btruncate\s+\S|\bmkdir\s+\S|\btouch\s+\S|\bcp\s+\S|\bmv\s+\S|\brm\s+\S|\bnode\s+(?:-e|--eval)\b[\s\S]*writeFile|\bpython[0-9.]*\s+(?:-c|-)\b[\s\S]*open\(/;

const TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py|rs)$|Test\.java$|_test\.exs$|(?:^|\/)(?:test|tests|__tests__)\/)/i;

export function classifyCheckCommand(command) {
  const cmd = String(command ?? "").trim();
  if (!cmd) return null;
  // Pure informational invocations never count as verification.
  if (/^[^\n;&|]*(?:--version|--help)\s*$/.test(cmd) && !/[;&|]\s*\S+\s+(?:test|run)/.test(cmd)) return null;
  if (TEST_RE.test(cmd) || INLINE_SCRIPT_RE.test(cmd)) return "test";
  if (TYPECHECK_RE.test(cmd)) return "typecheck";
  if (BUILD_LINT_RE.test(cmd)) return "build";
  return null;
}

export function looksLikeShellWrite(command) {
  return SHELL_WRITE_RE.test(String(command ?? ""));
}

export function isDiffReadCommand(command) {
  const cmd = String(command ?? "");
  if (!/\bgit\s+diff\b/.test(cmd)) return false;
  if (/\s(?:--stat|--name-only|--name-status|--numstat|--shortstat|--summary)(?:\s|$|=)/.test(cmd)) return false;
  return true;
}

export function extractExitCode(event) {
  const meta = event?.result?.metadata ?? {};
  const exit = meta.exit ?? meta.exitCode;
  if (typeof exit === "number" && Number.isFinite(exit)) return exit;
  const match = /(?:exit(?:ed)?(?:\s+code)?|status)\D{0,4}(\d{1,3})\b/i.exec(String(event?.error?.message ?? ""));
  if (match) return Number(match[1]);
  return null;
}

export function createEvidence() {
  return {
    editSeq: 0, // monotonic edit counter — avoids same-millisecond clock ties
    editCalls: 0,
    lastEditAt: 0,
    editedPaths: [],
    checks: [],
    diffReadsAfterEdit: 0,
  };
}

function addEditedPath(ev, input) {
  if (!input || typeof input !== "object") return;
  const p = input.path ?? input.filePath;
  if (typeof p === "string" && p.trim() && !ev.editedPaths.includes(p)) {
    ev.editedPaths.push(p);
    if (ev.editedPaths.length > 100) ev.editedPaths.shift();
  }
}

export function recordToolAfter(ev, event, now = Date.now()) {
  const tool = String(event?.tool ?? "");
  const completed = event?.status === "completed";

  if (EDIT_TOOLS.has(tool)) {
    if (completed) {
      ev.editCalls += 1;
      ev.editSeq += 1;
      ev.lastEditAt = now;
      addEditedPath(ev, event.input);
    }
    return;
  }

  if (!SHELL_TOOLS.has(tool)) return;
  const input = event.input && typeof event.input === "object" ? event.input : {};
  const command = typeof input.command === "string" ? input.command : String(input.command ?? "");
  if (!command.trim()) return;

  // A shell command that writes files counts as an edit and advances the edit counter BEFORE check evaluation.
  if (completed && looksLikeShellWrite(command) && !classifyCheckCommand(command)) {
    ev.editCalls += 1;
    ev.editSeq += 1;
    ev.lastEditAt = now;
  }

  const kind = classifyCheckCommand(command);
  if (kind) {
    const exit = extractExitCode(event);
    const passed = completed && (exit === null || exit === 0);
    ev.checks.push({
      kind,
      command: command.slice(0, 400),
      workdir: input.workdir ? String(input.workdir) : undefined,
      passed,
      exit,
      editSeq: ev.editSeq, // check ran at this edit generation; only editSeq === ev.editSeq is "after latest edit"
      at: now,
    });
    if (ev.checks.length > 80) ev.checks.splice(0, ev.checks.length - 80);
  }

  if (completed && now >= ev.lastEditAt && isDiffReadCommand(command)) {
    ev.diffReadsAfterEdit += 1;
  }
}

function normalizeCommand(cmd) {
  return cmd.trim().replace(/\s+/g, " ");
}

export function computeMechanicalProblems(ev, { codeChanged, hygieneProblems = [] } = {}) {
  const problems = [...new Set(hygieneProblems)];
  if (codeChanged) {
    const afterEdit = ev.checks.filter((c) => c.editSeq === ev.editSeq);
    const passingAfterEdit = afterEdit.filter((c) => c.passed);

    // green-checkpoint lite: a command that passed earlier in this cycle must not end red.
    const byCmd = new Map();
    for (const c of ev.checks) {
      const key = normalizeCommand(c.command);
      const entry = byCmd.get(key) ?? { command: c.command, passedOnce: false, latest: c };
      if (c.passed) entry.passedOnce = true;
      entry.latest = c;
      byCmd.set(key, entry);
    }
    const regressed = [...byCmd.values()].filter((e) => e.passedOnce && !e.latest.passed);
    if (regressed.length > 0) {
      problems.push(
        `Previously passing check(s) now fail on the current tree: ${regressed.map((r) => r.command).slice(0, 4).join("; ")}`,
      );
    }

    if (passingAfterEdit.length === 0) {
      const failedAfter = afterEdit.filter((c) => !c.passed);
      if (failedAfter.length > 0) {
        const lastFew = failedAfter.slice(-3).map((c) => `\`${c.command}\`${c.exit !== null ? ` (exit ${c.exit})` : " (error)"}`);
        problems.push(`Checks ran after your latest edit but none passed: ${lastFew.join(", ")}.`);
      } else {
        problems.push("Source files changed, but no test, typecheck, lint, or build command ran after your latest edit.");
      }
    }
  }
  return problems.slice(0, 8);
}

export function checkDiffHygiene(diffText, untracked = []) {
  const problems = new Set();
  let currentFile = "";
  for (const line of String(diffText ?? "").split("\n")) {
    const header = /^\+\+\+ (?:b\/)?(.*)$/.exec(line);
    if (header) {
      currentFile = header[1].trim();
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const content = line.slice(1);
    if (/^(<<<<<<<|>>>>>>>)(?:\s|$)/.test(content)) {
      problems.add(`Merge conflict marker added in ${currentFile || "(unknown file)"}`);
    }
    const focused = /(?<![\w.])(?:fdescribe|fit)\s*\(/.test(content)
      || (TEST_FILE_RE.test(currentFile) && /(?<![\w.])(?:it|test|describe|context)\.only\s*\(/.test(content));
    if (focused) {
      problems.add(`Focused test-only call (.only/fdescribe) left in ${currentFile || "(unknown file)"}`);
    }
  }
  for (const file of untracked) {
    if (/\.(?:orig|rej|bak)$/i.test(file)) {
      problems.add(`Stray patch/backup file left untracked: ${file}`);
    }
  }
  return [...problems].filter(Boolean).slice(0, 8);
}

export function formatChecksForPacket(ev) {
  if (!ev || ev.checks.length === 0) return "No test/typecheck/build commands were recorded by the harness.";
  const lines = ev.checks.slice(-25).map((c) => {
    const status = c.passed ? "PASSED" : `FAILED${c.exit !== null ? ` (exit ${c.exit})` : ""}`;
    const fresh = c.editSeq === ev.editSeq ? "after latest edit" : "BEFORE latest edit";
    return `- [${status}; ${fresh}] ${c.command}${c.workdir ? ` (workdir: ${c.workdir})` : ""}`;
  });
  return lines.join("\n");
}
