import { copyFile, lstat, mkdir, mkdtemp, readlink, realpath, rm, symlink } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runGit, listUntracked, isSecretPath } from "./git.js";

// Ignored dependency directories linked into the copy so project tests can run there.
const DEPENDENCY_DIRS = new Set(["node_modules", ".venv", "venv", "vendor"]);

function gitOrThrow(cwd, args, options) {
  const res = runGit(cwd, args, options);
  if (!res.ok) throw new Error(`git ${args[0]} failed: ${res.stderr.trim().slice(0, 300) || `exit ${res.code}`}`);
  return res.stdout;
}

const splitZ = (text) => text.split("\0").filter(Boolean);

async function copyEntry(from, to) {
  const st = await lstat(from).catch(() => null);
  if (!st || st.isDirectory()) return; // deleted, or a submodule
  await mkdir(dirname(to), { recursive: true });
  if (st.isSymbolicLink()) await symlink(await readlink(from), to);
  else if (st.isFile()) await copyFile(from, to, constants.COPYFILE_FICLONE);
}

/**
 * Throwaway copy of the working tree for reviewer shell commands: an independent clone (own refs and
 * index, no remote) holding the current tracked and untracked files. Other ignored files, such as .env, are left out.
 */
export async function createSandbox(root) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "final-verify-")));
  const dir = join(base, basename(root) || "repo");
  const remove = () => rm(base, { recursive: true, force: true }).catch(() => {});
  try {
    gitOrThrow(base, ["clone", "--quiet", "--shared", "--no-checkout", "--", root, dir], { timeoutMs: 60_000 });
    runGit(dir, ["remote", "remove", "origin"]);
    if (runGit(dir, ["rev-parse", "--verify", "HEAD"]).ok) gitOrThrow(dir, ["reset", "--quiet"], { timeoutMs: 30_000 });

    const tracked = splitZ(gitOrThrow(root, ["ls-files", "-z"], { timeoutMs: 10_000 }));
    const files = [...new Set([...tracked, ...listUntracked(root).filter((p) => !isSecretPath(p))])];
    for (let i = 0; i < files.length; i += 64) {
      await Promise.all(files.slice(i, i + 64).map((p) => copyEntry(join(root, p), join(dir, p))));
    }

    const ignored = splitZ(
      runGit(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], { timeoutMs: 10_000 }).stdout,
    );
    for (const entry of ignored) {
      const path = entry.replace(/\/$/, "");
      if (!DEPENDENCY_DIRS.has(basename(path))) continue;
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await symlink(join(root, path), join(dir, path), "junction").catch(() => {});
    }
    return { root, dir, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}

function replacePath(text, from, to) {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![\\w.-])${escaped}(?![\\w.-])`, "g"), () => to);
}

/** Point a reviewer shell call at the copy: its workdir and any absolute mention of the real repository. */
export function redirectShellInput(input, sandbox, cwd) {
  const aliases = [...new Set([sandbox.root, ...(sandbox.rootAliases ?? [])])].sort((a, b) => b.length - a.length);
  const map = (path) => {
    for (const root of aliases) {
      const rel = relative(root, path);
      if (rel === "") return sandbox.dir;
      if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return join(sandbox.dir, rel);
    }
    return path;
  };
  const requested = typeof input.workdir === "string" && input.workdir ? input.workdir : ".";
  let command = String(input.command ?? "");
  for (const root of aliases) command = replacePath(command, root, sandbox.dir);
  return { ...input, command, workdir: map(resolve(cwd, requested)) };
}
