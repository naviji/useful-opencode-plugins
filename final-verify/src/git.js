import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, openSync, readFileSync, realpathSync, readSync, closeSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function runGit(cwd, args, { timeoutMs = 8000 } = {}) {
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
    const res = spawnSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return {
      ok: res.status === 0,
      code: typeof res.status === "number" ? res.status : -1,
      stdout: typeof res.stdout === "string" ? res.stdout : "",
      stderr: typeof res.stderr === "string" ? res.stderr : "",
    };
  } catch (error) {
    return { ok: false, code: -1, stdout: "", stderr: String(error?.message ?? error) };
  }
}

export function resolveRepoRoot(cwd) {
  const res = runGit(cwd, ["rev-parse", "--show-toplevel"], { timeoutMs: 3000 });
  return res.ok ? res.stdout.trim() || null : null;
}

export function getHeadSha(root) {
  const res = runGit(root, ["rev-parse", "--verify", "HEAD"], { timeoutMs: 3000 });
  return res.ok ? res.stdout.trim() || null : null;
}

export function listUntracked(root) {
  const res = runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"], { timeoutMs: 5000 });
  if (!res.ok) return [];
  return res.stdout.split("\0").filter(Boolean).sort();
}

export function getDiff(root, baseRef) {
  if (baseRef) {
    return runGit(root, ["diff", "--no-ext-diff", "--no-color", baseRef, "--"], { timeoutMs: 10_000 }).stdout;
  }
  const hasHead = Boolean(getHeadSha(root));
  if (hasHead) return runGit(root, ["diff", "--no-ext-diff", "--no-color", "HEAD", "--"], { timeoutMs: 10_000 }).stdout;
  // Unborn HEAD: combine unstaged and staged diffs against the empty tree.
  const unstaged = runGit(root, ["diff", "--no-ext-diff", "--no-color", "--"], { timeoutMs: 10_000 }).stdout;
  const staged = runGit(root, ["diff", "--no-ext-diff", "--no-color", "--cached", "--"], { timeoutMs: 10_000 }).stdout;
  return [unstaged, staged].filter(Boolean).join("\n");
}

export function diffNames(root, baseRef) {
  const args = baseRef
    ? ["diff", "--name-only", "-z", baseRef, "--"]
    : getHeadSha(root)
      ? ["diff", "--name-only", "-z", "HEAD", "--"]
      : ["ls-files", "-z"];
  const res = runGit(root, args, { timeoutMs: 5000 });
  return res.ok ? res.stdout.split("\0").filter(Boolean) : [];
}

/** Added plus deleted lines in `paths` relative to baseRef; untracked files count in full, binary files as unlimited. */
export function countChangedLines(root, baseRef, paths, untracked = []) {
  const wanted = new Set(paths);
  const args = ["diff", "--no-ext-diff", "--no-renames", "--numstat", "-z", ...(baseRef ? [baseRef] : []), "--"];
  const res = runGit(root, args, { timeoutMs: 10_000 });
  if (!res.ok) return Infinity; // unknown size: never skip a review because git failed
  let total = 0;
  for (const row of res.stdout.split("\0").filter(Boolean)) {
    const [added, deleted, ...name] = row.split("\t");
    if (!wanted.has(name.join("\t"))) continue;
    total += added === "-" ? Infinity : Number(added) + Number(deleted);
  }
  for (const p of untracked) {
    if (!wanted.has(p)) continue;
    try {
      const buf = readFileSync(join(root, p));
      if (isBinaryBuffer(buf)) return Infinity;
      const text = buf.toString("utf8");
      total += text ? text.replace(/\n$/, "").split("\n").length : 0;
    } catch {
      return Infinity;
    }
  }
  return total;
}

function hashFileContent(absPath) {
  try {
    const st = statSync(absPath);
    if (!st.isFile()) return `<not-file:${st.size}>`;
    if (st.size <= 2 * 1024 * 1024) return sha256(readFileSync(absPath));
  } catch {
    return "<deleted-or-unreadable>";
  }
  return hashFileHead(absPath);
}

function hashFileHead(absPath, maxBytes = 64 * 1024) {
  let fd;
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return `skip:${st.size}`;
    const buf = Buffer.alloc(Math.min(maxBytes, st.size));
    fd = openSync(absPath, "r");
    const read = readSync(fd, buf, 0, buf.length, 0);
    return sha256(buf.subarray(0, read).toString("utf8")) + `:${st.size}`;
  } catch {
    return "unreadable";
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Capture the working tree relative to a fixed baseline commit (or HEAD when baseRef is null).
 * Using a fixed baseRef means commits made by the builder during the session are included.
 */
export function captureWorkingState(root, baseRef = null) {
  const effectiveBase = baseRef ?? getHeadSha(root);
  const diffText = getDiff(root, effectiveBase);
  const untracked = listUntracked(root);
  const names = [...new Set([...diffNames(root, effectiveBase), ...untracked])].sort();
  const statusShort = runGit(root, ["status", "--short", "-uall"], { timeoutMs: 5000 }).stdout;
  const fileHashes = {};
  for (const p of names) fileHashes[p] = hashFileContent(join(root, p));
  const digest = sha256(`${diffText}
${JSON.stringify(fileHashes)}`);
  return { root, baseRef: effectiveBase, diffText, untracked, changedPaths: names, statusShort, fileHashes, digest };
}

/** Dotenv files, except committed-by-convention templates such as .env.example. */
export function isSecretPath(filePath) {
  const base = String(filePath).split("/").pop().toLowerCase();
  return /^\.env(\.|$)|\.env$/.test(base) && !/\.(example|sample|template)$/.test(base);
}

export function isBinaryBuffer(buf) {
  return buf.includes(0);
}

/**
 * Read untracked file bodies for the review packet (bounded, text-only, never follows links outside root).
 */
export function readUntrackedContents(root, files, { maxFileChars, maxUntrackedTotalChars }) {
  const blocks = [];
  let total = 0;
  const omitted = [];
  for (const relPath of files) {
    if (isSecretPath(relPath)) {
      omitted.push(`${relPath} (possible secrets, contents withheld)`);
      continue;
    }
    const abs = resolve(root, relPath);
    try {
      const lst = lstatSync(abs);
      if (!lst.isFile() && !lst.isSymbolicLink()) continue;
      const real = realpathSync(abs);
      const rel = relative(realpathSync(root), real);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        omitted.push(`${relPath} (link outside repository)`);
        continue;
      }
      const st = statSync(real);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) {
        omitted.push(`${relPath} (large/binary file, ${st.size} bytes)`);
        continue;
      }
      const head = readFileSync(real).subarray(0, Math.min(st.size, 8192));
      if (isBinaryBuffer(head)) {
        omitted.push(`${relPath} (binary)`);
        continue;
      }
      if (total >= maxUntrackedTotalChars) {
        omitted.push(`${relPath} (packet size limit; read with your read tool)`);
        continue;
      }
      const raw = readFileSync(real, "utf8");
      const clipped = raw.length > maxFileChars
        ? `${raw.slice(0, maxFileChars)}\n[... truncated at ${maxFileChars} chars — use your read tool to see the rest ...]`
        : raw;
      const block = `--- ${relPath} (untracked new file, full text) ---\n${clipped}`;
      blocks.push(block);
      total += block.length;
    } catch {
      omitted.push(`${relPath} (unreadable)`);
    }
  }
  if (omitted.length) {
    blocks.push(`[Files not embedded below/above — read them with your read tool if relevant:\n${omitted.map((o) => `- ${o}`).join("\n")}\n]`);
  }
  return blocks.join("\n\n");
}

/**
 * Suggest real verification commands that exist in this repository (never invent scripts).
 */
export function suggestProjectChecks(root) {
  const out = [];
  try {
    const pkgPath = join(root, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const scripts = pkg?.scripts ?? {};
      const pm = existsSync(join(root, "pnpm-lock.yaml"))
        ? "pnpm"
        : existsSync(join(root, "yarn.lock"))
          ? "yarn"
          : existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb"))
            ? "bun"
            : "npm";
      if (scripts.test) out.push(pm === "npm" ? "npm test" : `${pm} test`);
      for (const name of ["typecheck", "check", "lint", "build"]) {
        if (scripts[name]) {
          if (name === "typecheck") out.push(pm === "npm" ? "npm run typecheck" : `${pm} typecheck`);
          else out.push(pm === "npm" ? `npm run ${name}` : `${pm} ${name}`);
        }
      }
    }
  } catch {
    // ignore malformed package.json
  }
  if (out.length === 0) {
    if (existsSync(join(root, "pyproject.toml")) || existsSync(join(root, "pytest.ini"))) out.push("pytest");
    if (existsSync(join(root, "go.mod"))) out.push("go test ./...");
    if (existsSync(join(root, "Cargo.toml"))) out.push("cargo test");
    if (existsSync(join(root, "mix.exs"))) out.push("mix test");
  }
  return [...new Set(out)].slice(0, 5);
}
