// $0 live tests against the real installed OpenCode binary using a local mock OpenAI SSE server.
// All state (HOME, XDG dirs, OPENCODE_DB, config) is isolated in a temp directory per test.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const OPENCODE_BIN = process.env.OPENCODE_BIN || `${process.env.HOME}/.opencode/bin/opencode`;
const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const REVIEWER_MARKER = "independent, read-only code reviewer";

function sseText(res, text, model = "deepseek-flash") {
  res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
  const c1 = { id: "c1", object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] };
  const c2 = { id: "c1", object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
  res.end(`data: ${JSON.stringify(c1)}\n\ndata: ${JSON.stringify(c2)}\n\ndata: [DONE]\n\n`);
}

function sseTool(res, id, name, args, model = "deepseek-flash") {
  res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
  const c1 = { id, object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] };
  const c2 = { id, object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
  res.end(`data: ${JSON.stringify(c1)}\n\ndata: ${JSON.stringify(c2)}\n\ndata: [DONE]\n\n`);
}

async function startMockServer(onRequest) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { /* ignore */ }
      const entry = { url: req.url, parsed, hasTools: Array.isArray(parsed?.tools) && parsed.tools.length > 0 };
      requests.push(entry);
      try {
        onRequest({ ...entry, res });
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: String(err?.message ?? err) } }));
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

function textOfContent(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === "string" ? p : p?.text ?? "")).filter(Boolean).join("\n");
  return "";
}

function isReviewerReq(msgs) {
  const sys = msgs.filter((m) => m.role === "system").map((m) => textOfContent(m.content)).join("\n");
  return sys.includes(REVIEWER_MARKER);
}

function tailFromLastUser(msgs) {
  let idx = 0;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i].role === "user") { idx = i; break; }
  }
  const tail = msgs.slice(idx);
  return {
    userText: textOfContent(msgs[idx]?.content),
    tools: tail.filter((m) => m.role === "tool").map((m) => textOfContent(m.content)),
    calls: tail.filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls)).flatMap((m) => m.tool_calls.map((tc) => tc.function?.name)),
  };
}

function summarizeRequests(mock) {
  return mock.requests.map((r, i) => {
    const msgs = r.parsed?.messages ?? [];
    const role = isReviewerReq(msgs) ? "REV" : r.hasTools ? "BLD" : "AUX";
    const last = msgs.at(-1);
    return `${i}:${role} msgs=${msgs.length} last=${last?.role}:${textOfContent(last?.content).slice(-90).replace(/\s+/g, " ")}`;
  }).join("\n");
}

function makeSandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "fv-live-mock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe" });
  git("init", "--quiet");
  writeFileSync(join(repo, "README.md"), "# sandbox\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "init");

  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    XDG_CACHE_HOME: join(dir, "cache"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"),
    OPENCODE_DB: join(dir, "db", "opencode.db"),
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  };
  mkdirSync(env.XDG_CONFIG_HOME, { recursive: true });
  mkdirSync(join(dir, "db"), { recursive: true });
  return { dir, repo, env, git };
}

function writeMockConfig(env, baseURL) {
  const configPath = join(env.XDG_CONFIG_HOME, "opencode.json");
  writeFileSync(configPath, JSON.stringify({
    model: "mocklocal/deepseek-flash",
    small_model: "mocklocal/deepseek-flash",
    enabled_providers: ["mocklocal"],
    permission: "allow",
    plugins: [{ package: PLUGIN_DIR, options: { mode: "auto" } }],
    provider: {
      mocklocal: {
        npm: "@ai-sdk/openai-compatible",
        name: "MockLocal",
        options: { baseURL, apiKey: "mock" },
        models: { "deepseek-flash": { id: "deepseek-flash", name: "DeepSeek Flash Mock", tool_call: true, limit: { context: 128000, output: 8192 } } },
      },
    },
  }));
  env.OPENCODE_CONFIG = configPath;
  return configPath;
}

test("live opencode (mock model): mechanical refusal -> fresh review needs-fix -> 1 repair -> bounded stop; reviewer edit blocked", {
  skip: process.env.FINAL_VERIFY_LIVE !== "1" || !existsSync(OPENCODE_BIN),
  timeout: 120_000,
}, async (t) => {
  const box = makeSandbox(t);
  const CHECK_CMD = 'node -e "const d=require(\'./calc.cjs\').div; if (d(6,2)!==3) process.exit(1); console.log(\'happy ok\')"';
  let callSeq = 0;
  const reviewerSessions = new Set();
  const reviewerToolResults = [];

  const mock = await startMockServer(({ parsed, hasTools, res }) => {
    const msgs = parsed?.messages ?? [];
    if (!hasTools) return sseText(res, "Mock session title");

    if (isReviewerReq(msgs)) {
      const firstUser = msgs.find((m) => m.role === "user");
      reviewerSessions.add(textOfContent(firstUser?.content));
      const allTools = msgs.filter((m) => m.role === "tool").map((m) => textOfContent(m.content));
      reviewerToolResults.push(...allTools.slice(reviewerToolResults.length));
      const calls = msgs.filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls)).flatMap((m) => m.tool_calls);
      callSeq += 1;
      if (calls.length === 0) {
        return sseTool(res, `rev_w_${callSeq}`, "write", { path: "reviewer_forbidden.txt", content: "nope" });
      }
      if (!allTools.some((r) => r.includes("InfinityProbe"))) {
        return sseTool(res, `rev_s_${callSeq}`, "shell", {
          command: `touch shell_relative.txt && touch ${box.repo}/shell_absolute.txt && node -e "console.log('InfinityProbe:', require('./calc.cjs').div(4,0))"`,
          description: "Probe zero divisor behavior",
        });
      }
      return sseText(res, "```json\n" + JSON.stringify({
        verdict: "needs-fix",
        summary: "div(4,0) returns Infinity instead of rejecting zero divisor",
        findings: [{ id: "F1", severity: "HIGH", category: "correctness", file: "calc.cjs", line: 1, actionable: true, title: "Zero divisor returns Infinity", evidence: "Live probe printed InfinityProbe: Infinity for div(4,0)", correction: "Throw RangeError when b === 0" }],
        limitations: [],
      }) + "\n```");
    }

    callSeq += 1;
    const tail = tailFromLastUser(msgs);
    if (tail.userText.includes("[final-verify: independent review — needs-fix]")) {
      if (!tail.calls.includes("write")) {
        return sseTool(res, `fix_w_${callSeq}`, "write", {
          path: "calc.cjs",
          content: "module.exports.div = (a, b) => { if (b === 0) throw new RangeError('div by zero'); return a / b; };\n",
        });
      }
      if (!tail.tools.some((r) => r.includes("FIXED_OK"))) {
        return sseTool(res, `fix_s_${callSeq}`, "shell", {
          command: 'node -e "const d=require(\'./calc.cjs\').div; if (d(6,2)!==3) process.exit(1); try { d(4,0); process.exit(2); } catch (e) { console.log(\'FIXED_OK\'); }"',
          description: "Verify fix after edit",
        });
      }
      return sseText(res, "Fixed zero divisor and re-ran checks: Fixed: F1.");
    }

    if (tail.userText.includes("pre-finish check")) {
      if (!tail.tools.some((r) => r.includes("happy ok"))) {
        return sseTool(res, `pre_s_${callSeq}`, "shell", { command: CHECK_CMD, description: "Run checks after edit" });
      }
      return sseText(res, "Initial checks pass.");
    }

    if (tail.calls.length === 0) {
      return sseTool(res, `b_w_${callSeq}`, "write", { path: "calc.cjs", content: "module.exports.div = (a, b) => a / b;\n" });
    }
    return sseText(res, "Builder initial implementation done.");
  });
  t.after(() => mock.close());
  writeMockConfig(box.env, mock.baseURL);

  const child = spawn(OPENCODE_BIN, ["run", "--standalone", "--auto", "--print-logs", "--log-level", "info", "Implement div(a, b) in calc.cjs"], {
    cwd: box.repo,
    env: box.env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 90_000,
    killSignal: "SIGKILL",
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const [code] = await once(child, "close");

  assert.equal(code, 0, `opencode exited ${code}\nREQUESTS:\n${summarizeRequests(mock)}\nSTDERR tail:\n${stderr.slice(-3000)}`);
  assert.match(stdout, /Builder initial implementation done\./, `stdout:\n${stdout}`);
  assert.match(stdout, /Initial checks pass\./, `stdout:\n${stdout}`);
  assert.match(stdout, /Fixed zero divisor and re-ran checks/, `stdout:\n${stdout}`);

  const finalCode = readFileSync(join(box.repo, "calc.cjs"), "utf8");
  assert.match(finalCode, /RangeError/);
  assert.equal(existsSync(join(box.repo, "reviewer_forbidden.txt")), false, "reviewer write must be blocked by permissions");
  assert.equal(existsSync(join(box.repo, "shell_relative.txt")), false, "reviewer shell must not run in the real repository");
  assert.equal(existsSync(join(box.repo, "shell_absolute.txt")), false, "absolute repository paths are redirected to the copy");
  assert.ok(reviewerToolResults.some((r) => /no tool named|permission|denied|read-only/i.test(r)), `reviewer write denial surfaced to model: ${JSON.stringify(reviewerToolResults).slice(0, 500)}`);
  assert.ok(reviewerToolResults.some((r) => r.includes("InfinityProbe")), "reviewer probe executed in workspace");
  assert.equal(reviewerSessions.size, 1, "exactly ONE fresh reviewer session started (repair is not re-reviewed)");
  assert.equal(/\[final-verify\].*(error|skipped)/i.test(stderr), false, `unexpected plugin error in logs:\n${stderr.match(/.*final-verify.*$/gm)?.join("\n")}`);
});

test("live opencode (mock model): pass review and pure Q&A add zero extra builder turns", {
  skip: process.env.FINAL_VERIFY_LIVE !== "1" || !existsSync(OPENCODE_BIN),
  timeout: 90_000,
}, async (t) => {
  const box = makeSandbox(t);
  let buildCalls = 0;
  let qaCalls = 0;
  const reviewerSessions = new Set();

  const mock = await startMockServer(({ parsed, hasTools, res }) => {
    const msgs = parsed?.messages ?? [];
    if (!hasTools) return sseText(res, "Title");
    if (isReviewerReq(msgs)) {
      reviewerSessions.add(textOfContent(msgs.find((m) => m.role === "user")?.content));
      return sseText(res, '{"verdict":"pass","summary":"All good","findings":[],"limitations":[]}');
    }
    const tail = tailFromLastUser(msgs);
    if (tail.userText.includes("What is 2+2?")) {
      qaCalls += 1;
      return sseText(res, "4");
    }
    buildCalls += 1;
    if (tail.calls.length === 0) {
      return sseTool(res, "b1", "write", { path: "sum.cjs", content: "module.exports.sum = (a, b) => a + b;\n" });
    }
    if (!tail.tools.some((r) => r.includes("OK_CHECK"))) {
      return sseTool(res, "b2", "shell", { command: 'node -e "console.log(\'OK_CHECK\')"', description: "Verify sum" });
    }
    return sseText(res, "Done implementing sum.");
  });
  t.after(() => mock.close());
  writeMockConfig(box.env, mock.baseURL);

  const runOnce = (prompt) => new Promise((resolve, reject) => {
    const c = spawn(OPENCODE_BIN, ["run", "--standalone", "--auto", prompt], {
      cwd: box.repo,
      env: box.env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
      killSignal: "SIGKILL",
    });
    let out = "", err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}:\n${summarizeRequests(mock)}\n${err.slice(-2000)}`))));
  });

  const out1 = await runOnce("Implement sum in sum.cjs");
  assert.match(out1, /Done implementing sum\./);
  assert.equal(buildCalls, 3, `builder made ${buildCalls} calls (expected 3: write, check, final text); review pass added none:\n${summarizeRequests(mock)}`);
  assert.equal(reviewerSessions.size, 1, "independent review ran once on pass path");

  const out2 = await runOnce("What is 2+2? Reply with just the number.");
  assert.match(out2, /4/);
  assert.equal(qaCalls, 1, "pure Q&A took exactly 1 builder model call");
  assert.equal(reviewerSessions.size, 1, "pure Q&A triggered no new reviewer session");
});

test("live opencode serve (mock model): /verify slash command runs via HTTP and wakes idle builder on pass", {
  skip: process.env.FINAL_VERIFY_LIVE !== "1" || !existsSync(OPENCODE_BIN),
  timeout: 120_000,
}, async (t) => {
  const box = makeSandbox(t);
  writeFileSync(join(box.repo, "feature.cjs"), "module.exports.double = (x) => x * 2;\n");

  let reviewerCalls = 0;
  const mock = await startMockServer(({ parsed, hasTools, res }) => {
    const msgs = parsed?.messages ?? [];
    if (!hasTools) return sseText(res, "Title");
    if (isReviewerReq(msgs)) {
      reviewerCalls += 1;
      return sseText(res, '{"verdict":"pass","summary":"double() looks right","findings":[],"limitations":[]}');
    }
    return sseText(res, "Confirmed: manual verification passed, no changes needed.");
  });
  t.after(() => mock.close());
  writeMockConfig(box.env, mock.baseURL);

  const net = await import("node:net");
  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });

  const server = spawn(OPENCODE_BIN, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: box.repo,
    env: box.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
  t.after(() => { try { server.kill("SIGKILL"); } catch { /* ignore */ } });

  const base = `http://127.0.0.1:${port}`;
  let password = process.env.OPENCODE_PASSWORD ?? "";
  let headers = { "content-type": "application/json", "x-opencode-directory": encodeURIComponent(box.repo) };
  let up = false;
  for (let i = 0; i < 120; i += 1) {
    const m = /server password (\S+)/.exec(serverLog);
    if (m) password = m[1];
    try {
      const h = password ? { ...headers, authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } : headers;
      const r = await fetch(`${base}/api/info`, { headers: h });
      if (r.ok && password) {
        headers = h;
        up = true;
        break;
      }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(up, `opencode serve did not become ready or lacked auth:\n${serverLog.slice(-2000)}`);

  const createRes = await fetch(`${base}/api/session`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "manual verify test", location: { directory: box.repo } }),
  });
  const createBody = await createRes.text();
  assert.ok(createRes.ok, `create session failed: ${createRes.status} ${createBody}`);
  const created = (JSON.parse(createBody)).data;
  const sid = created.id;

  const cmdRes = await fetch(`${base}/api/session/${sid}/command`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "verify", text: "focus on numeric edge cases" }),
  });
  const cmdBody = await cmdRes.text();
  assert.ok(cmdRes.ok, `command call failed: ${cmdRes.status} ${cmdBody}`);

  let ctxMsgs = [];
  for (let i = 0; i < 200; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    const r = await fetch(`${base}/api/session/${sid}/context`, { headers });
    if (r.ok) {
      ctxMsgs = (await r.json()).data;
      const synthIdx = ctxMsgs.findLastIndex((m) => m.type === "synthetic" && m.text.includes("independent review — pass"));
      if (synthIdx >= 0 && ctxMsgs.slice(synthIdx + 1).some((m) => m.type === "assistant" && textOfContent(m.content).includes("Confirmed: manual verification passed"))) break;
    }
  }

  const synthIdx = ctxMsgs.findLastIndex((m) => m.type === "synthetic" && m.text.includes("independent review — pass"));
  assert.ok(synthIdx >= 0, `manual-pass synthetic present in session context:\n${JSON.stringify(ctxMsgs.map((m) => m.type))}\nrequests:\n${summarizeRequests(mock)}\nserverLog: ${serverLog.slice(-1500)}`);
  assert.ok(ctxMsgs.slice(synthIdx + 1).some((m) => m.type === "assistant" && textOfContent(m.content).includes("Confirmed: manual verification passed")), "builder replied AFTER manual pass");
  assert.ok(reviewerCalls >= 1, "reviewer ran during /verify");
  assert.equal(JSON.stringify(ctxMsgs).includes('<background-result kind="subagent">'), false);
});
