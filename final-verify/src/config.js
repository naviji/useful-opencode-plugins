const DEFAULT_IGNORED_BASENAMES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "uv.lock",
  "pipfile.lock",
  "gemfile.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  ".gitignore",
  ".gitattributes",
  ".ds_store",
  "license",
  "license.md",
  "license.txt",
]);

const DEFAULT_IGNORED_EXTENSIONS = [
  ".md",
  ".markdown",
  ".mdx",
  ".rst",
  ".adoc",
  ".txt",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".pdf",
  ".woff",
  ".woff2",
  ".ttf",
  ".map",
];

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function parseModelRef(value) {
  if (!value) return null;
  if (typeof value === "object") {
    const providerID = value.providerID ?? value.provider;
    const id = value.id ?? value.modelID ?? value.model;
    if (!providerID || !id) return null;
    return { providerID: String(providerID), id: String(id), ...(value.variant ? { variant: String(value.variant) } : {}) };
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  return { providerID: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

export function resolveConfig(options = {}, env = process.env) {
  // Auto mode spends extra model calls, so it is opt-in.
  const mode = String(env.FINAL_VERIFY_MODE ?? options.mode ?? "manual").toLowerCase();
  const resolvedMode = ["auto", "manual", "off"].includes(mode) ? mode : "manual";

  let models = options.models ?? ["deepseek"];
  if (typeof env.FINAL_VERIFY_MODELS === "string" && env.FINAL_VERIFY_MODELS.trim()) {
    models = env.FINAL_VERIFY_MODELS.split(",").map((s) => s.trim()).filter(Boolean);
  } else if (typeof models === "string") {
    models = models.split(",").map((s) => s.trim()).filter(Boolean);
  }

  return {
    mode: resolvedMode,
    models: Array.isArray(models) ? models.map(String) : ["deepseek"],
    maxContractRefusals: positiveInt(options.maxContractRefusals ?? 1, 1),
    minChangedLines: positiveInt(options.minChangedLines, 0),
    maxRepairs: positiveInt(options.maxRepairs ?? 1, 1),
    reviewTimeoutMs: positiveInt(env.FINAL_VERIFY_REVIEW_TIMEOUT_MS ?? options.reviewTimeoutMs, 300_000),
    retryTimeoutMs: positiveInt(options.retryTimeoutMs, 90_000),
    reviewerSteps: positiveInt(options.reviewerSteps, 40),
    reviewModel: parseModelRef(env.FINAL_VERIFY_REVIEW_MODEL ?? options.reviewModel ?? null),
    maxDiffChars: positiveInt(options.maxDiffChars, 160_000),
    maxFileChars: positiveInt(options.maxFileChars, 24_000),
    maxUntrackedTotalChars: positiveInt(options.maxUntrackedTotalChars, 80_000),
    ignoredExtensions: Array.isArray(options.ignoredExtensions) ? options.ignoredExtensions : DEFAULT_IGNORED_EXTENSIONS,
    ignoredBasenames: new Set(
      Array.isArray(options.ignoredBasenames)
        ? options.ignoredBasenames.map((s) => String(s).toLowerCase())
        : DEFAULT_IGNORED_BASENAMES,
    ),
  };
}

export function modelMatchesPatterns(model, patterns) {
  if (!model || !Array.isArray(patterns) || patterns.length === 0) return false;
  const full = `${model.providerID ?? ""}/${model.id ?? model.modelID ?? ""}`.toLowerCase();
  return patterns.some((raw) => {
    const p = String(raw).trim().toLowerCase();
    if (!p) return false;
    if (p === "*") return true;
    if (p.length > 2 && p.startsWith("/") && p.lastIndexOf("/") > 0) {
      try {
        return new RegExp(p.slice(1, p.lastIndexOf("/")), p.slice(p.lastIndexOf("/") + 1)).test(full);
      } catch {
        // fall through to substring match
      }
    }
    if (p.includes("*")) {
      const escaped = p.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
      return new RegExp(`^${escaped}$`).test(full);
    }
    return full.includes(p);
  });
}

export function isCodePath(filePath, config) {
  const clean = String(filePath ?? "").trim().replace(/\\/g, "/");
  if (!clean) return false;
  const base = clean.split("/").pop().toLowerCase();
  if (config.ignoredBasenames.has(base)) return false;
  const dot = base.lastIndexOf(".");
  if (dot >= 0) {
    const ext = base.slice(dot);
    if (config.ignoredExtensions.includes(ext)) return false;
  }
  return true;
}
