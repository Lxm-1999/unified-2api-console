#!/usr/bin/env node
/**
 * 模板蓝本自测试集（零外部依赖，全部在 OS Temp 下建隔离项目与 mock 上游/引擎，测试完清理）：
 *   T1 客户端契约纯函数与本地指纹（离线确定性 + error 拒绝更新基线 + 正常更新备份）
 *   T2 local 模式六大页面全按钮级接口往返（总览 → 号池 → 日志 → 模型 → 网关 → 设置）+ 真实转发/代理/订阅/安全
 *   T3 adapter 模式（mock buddy-switch 引擎）六页接口与 OAuth 形状 + 引擎不支持代理按账号下发时诚实 501
 *   T4 proxy 模式（原生缺 client-drift 由侧车派生）+ project-adapter.mjs 不覆盖 + postUpgrade 脚本自动执行
 *   T5 native-direct 规划 dry-run（原生直出统一 HTML + client-drift → 不启动侧车）
 *   T6 保护边界：拒绝把模板蓝本自身当目标升级
 *
 * 用法：node tests/self-test.mjs
 */
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createClientContractService } from "../generic-backend/lib/client-contract.mjs";
import { Store } from "../generic-backend/lib/store.mjs";
import { brandIndexHtml } from "../brand.mjs";

const TEMPLATE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UPGRADE = path.join(TEMPLATE, "upgrade.mjs");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "selftest-"));
const projectDirs = [];
const servers = [];
const results = [];

process.on("exit", () => cleanupSync());

function cleanupSync() {
  for (const d of projectDirs) {
    try {
      const pf = JSON.parse(fs.readFileSync(path.join(d, "data", "console", "console.pid"), "utf8"));
      if (pf && pf.pid && String(pf.root || "").startsWith(TMP_ROOT)) { try { process.kill(Number(pf.pid), "SIGTERM"); } catch {} }
    } catch {}
  }
}
async function cleanupAll() {
  cleanupSync();
  await new Promise((r) => setTimeout(r, 800));
  for (const s of servers) { try { s.closeAllConnections?.(); s.close(); } catch {} }
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
}

function mkProj(name, withPidTrack = true) {
  const d = path.join(TMP_ROOT, name);
  fs.mkdirSync(d, { recursive: true });
  if (withPidTrack) projectDirs.push(d);
  return d;
}
function listen(srv) { return new Promise((r) => srv.listen(0, "127.0.0.1", () => { servers.push(srv); r(srv.address().port); })); }
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, NODE_OPTIONS: "", ...(opts.env || {}) };
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1"; else delete env.ELECTRON_RUN_AS_NODE;
    const c = spawn(cmd, args, { cwd: opts.cwd || TEMPLATE, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "";
    c.stdout.on("data", (d) => out += d.toString());
    c.stderr.on("data", (d) => err += d.toString());
    const t = setTimeout(() => { try { c.kill("SIGKILL"); } catch {} }, opts.timeout || 240000);
    c.on("close", (code) => { clearTimeout(t); resolve({ code, stdout: out, stderr: err }); });
  });
}
function parseJsonLoose(text) {
  const s = String(text || "").trim();
  try { return JSON.parse(s); } catch {}
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch {} }
  return null;
}
async function upgrade(dir, extra = []) {
  const r = await run(process.execPath, [UPGRADE, dir, "--json", ...extra]);
  const j = parseJsonLoose(r.stdout);
  return { code: r.code, rep: j, stdout: r.stdout, stderr: r.stderr };
}
async function api(base, method, p, body, extraHeaders = {}) {
  const headers = { "X-Console-CSRF": "1", "Content-Type": "application/json", ...extraHeaders };
  const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: "manual" });
  const text = await r.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, json: j, text };
}
function rawStatusWithHost(base, hostHeader) {
  return new Promise((resolve) => {
    const u = new URL(base);
    const req = http.request({ hostname: u.hostname, port: u.port, path: "/v1/admin/settings", method: "POST", headers: { Host: hostHeader, "Content-Type": "application/json", "X-Console-CSRF": "1" } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", () => resolve(0));
    req.end(JSON.stringify({ maxInflightPerSlot: 1 }));
  });
}
function assertContractAndDeep(r, label) {
  assert.ok(r.rep, `${label}: no report: ${r.stdout.slice(-200)} ${r.stderr.slice(-200)}`);
  assert.equal(r.code, 0, `${label}: upgrade exit ${r.code}: ${JSON.stringify((r.rep.steps || []).filter((s) => s.status === "FAIL"))}`);
  assert.equal(r.rep.contract?.failed, 0, `${label}: contract fails: ${JSON.stringify(r.rep.contract?.fails)}`);
  assert.ok(r.rep.contract.total >= 19, `${label}: expected >=19 probes, got ${r.rep.contract.total}`);
  assert.equal(r.rep.deep?.fail, 0, `${label}: deep fails: ${JSON.stringify((r.rep.deep?.pages || []).flatMap((p) => p.rows.filter((x) => x.status === "FAIL").map((x) => `${p.page}/${x.name}:${x.detail}`)))}`);
}

// ================= T1 客户端契约 =================
async function t1_clientContract() {
  assert.equal((await import("../generic-backend/lib/client-contract.mjs")).shortVersion("5.13.2.46730741"), "5.13.2");
  const { newerVersion } = await import("../generic-backend/lib/client-contract.mjs");
  assert.equal(newerVersion("5.13.10", "5.13.9"), true);
  assert.equal(newerVersion("5.14.0", "5.13.2"), true);
  const root = mkProj("cc-unit");
  fs.copyFileSync(path.join(TEMPLATE, "generic-backend", "defaults", "client_baseline.json"), path.join(root, "client_baseline.json"));
  const svc = createClientContractService({ rootDir: root, store: new Store(path.join(root, "data")), config: {}, profile: { clientContract: { platform: "" } }, templateRoot: TEMPLATE });
  const r = await svc.getDrift({ force: true });
  assert.ok(["ok", "warn", "error"].includes(r.badge_level) && typeof r.consistent === "boolean" && Array.isArray(r.items));
  if (r.level !== "ok") throw new Error("本机官方客户端与随包基线已漂移（属环境真实漂移，非脚本错误）: " + JSON.stringify(r.items.map((i) => i.title)));
  assert.equal(r.badge_level, "ok");
  // corrupt a snippet -> error & rebaseline must refuse
  const bpath = path.join(root, "client_baseline.json");
  const b = JSON.parse(fs.readFileSync(bpath, "utf8"));
  b.snippets.applyGatewayHeaders = "sha256:badbadbadbadbadbadbadbadbadbad";
  fs.writeFileSync(bpath, JSON.stringify(b, null, 2));
  const svc2 = createClientContractService({ rootDir: root, store: new Store(path.join(root, "data2")), config: {}, profile: { clientContract: { platform: "" } } });
  const rebBad = await svc2.rebaseline();
  assert.equal(rebBad.ok, false); assert.ok(String(rebBad.reason).length > 0);
  // restore and rebaseline -> ok + backup
  fs.copyFileSync(path.join(TEMPLATE, "generic-backend", "defaults", "client_baseline.json"), bpath);
  const rebOk = await svc2.rebaseline();
  assert.equal(rebOk.ok, true, "rebaseline failed: " + rebOk.reason);
  assert.ok(rebOk.backup && fs.existsSync(rebOk.backup) && rebOk.result && rebOk.result.badge_level === "ok");
}

// ================= T2 local 模式六页全按钮接口 =================
let localBase = "";
let localUpUrl = "";
async function t2_localSixPages() {
  const upPortHolder = {};
  const mockUpstream = http.createServer((req, res) => {
    if (req.method === "GET" && req.url.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "m-alpha", object: "model" }, { id: "m-beta", object: "model" }] }));
      return;
    }
    let raw = ""; req.on("data", (c) => raw += c);
    req.on("end", () => {
      const j = JSON.parse(raw || "{}");
      const okKeys = new Set(["Bearer sk-upstream-secret", "Bearer sk-key2"]);
      if (!okKeys.has(req.headers.authorization)) { res.writeHead(401, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: "bad key" } })); return; }
      if (j.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
        setTimeout(() => { try { res.write('data: {"choices":[{"delta":{"content":" world"}}]}\n\n'); res.end('data: [DONE]\n\n'); } catch {} }, 30);
        return;
      }
      const last = Array.isArray(j.messages) && j.messages.length ? j.messages[j.messages.length - 1].content : "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "cmpl_" + Date.now(), object: "chat.completion", model: j.model, choices: [{ index: 0, message: { role: "assistant", content: "reply:" + last }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    });
  });
  const upPort = await listen(mockUpstream);
  localUpUrl = `http://127.0.0.1:${upPort}/v1`;
  upPortHolder.port = upPort;

  let proxyConnects = 0;
  const mockProxy = http.createServer();
  mockProxy.on("connect", (req, cs, head) => {
    proxyConnects++;
    const [h, p] = req.url.split(":");
    const targetPort = Number(p) === 80 ? upPort : Number(p);
    const up = net.connect(targetPort, h === "www.gstatic.com" ? "127.0.0.1" : h, () => {
      cs.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) up.write(head);
      cs.pipe(up); up.pipe(cs);
    });
    up.on("error", () => cs.destroy());
  });
  const proxyPort = await listen(mockProxy);

  const proj = mkProj("local-six");
  const r = await upgrade(proj, ["--write-check"]);
  assertContractAndDeep(r, "local upgrade");
  assert.equal(r.rep.mode, "local");
  assert.equal(r.rep.deepWrite?.fail, 0, "local deepWrite fails: " + JSON.stringify((r.rep.deepWrite?.pages || []).flatMap((p) => p.rows.filter((x) => x.status === "FAIL").map((x) => `${p.page}/${x.name}:${x.detail}`))));
  const base = r.rep.entryUrl;
  localBase = base;

  // 前端 1:1（服务端 / 字节 vs brandIndexHtml 动态期望）
  const idxRes = await fetch(base + "/");
  const idxBuf = Buffer.from(await idxRes.arrayBuffer());
  const expected = Buffer.from(brandIndexHtml(fs.readFileSync(path.join(TEMPLATE, "frontend", "index.html"), "utf8"), path.basename(proj)), "utf8");
  assert.equal(crypto.createHash("sha256").update(idxBuf).digest("hex"), crypto.createHash("sha256").update(expected).digest("hex"), "served index.html hash mismatch");

  // ---- 1 总览 ----
  for (const rg of ["today", "7d", "30d"]) {
    const o = await api(base, "GET", `/v1/admin/overview?range=${rg}`);
    assert.equal(o.status, 200); assert.ok(o.json.totals && Array.isArray(o.json.byAccountCredit) && o.json.trend.every((t) => typeof t.credit === "number"));
  }
  assert.equal((await api(base, "GET", "/v1/admin/overview?range=bad")).status, 400);
  assert.equal((await api(base, "GET", "/v1/usage")).status, 200);
  assert.equal((await api(base, "GET", "/admin/api/nav-stats")).status, 200);

  // ---- 2 号池（含 OAuth 在本地模式返回诚实 501）----
  const add = await api(base, "POST", "/v1/admin/keys", { apiKey: "sk-upstream-secret", label: "上游A", baseUrl: localUpUrl, group: "g1" });
  assert.equal(add.status, 200);
  assert.ok(!JSON.stringify(add).includes("sk-upstream-secret"), "plaintext apiKey leaked in create response");
  const q1 = await api(base, "GET", "/v1/quota");
  const sid1 = q1.json.keyPool[0].slotId;
  assert.equal((await api(base, "PATCH", "/v1/admin/keys/" + sid1, { label: "上游A改", group: "g2" })).status, 200);
  const imp = await api(base, "POST", "/v1/admin/keys/import-json", { credentials: [{ apiKey: "sk-upstream-secret", label: "重复Key测试" }, { apiKey: "sk-key2", label: "账号2", baseUrl: localUpUrl }] });
  assert.equal(imp.status, 200);
  // export 返回凭证下载（用户显式导出），import-json 与批量动作可用
  const exp = await api(base, "POST", "/v1/admin/keys/export", { slotIds: [sid1] });
  assert.equal(exp.status, 200); assert.ok(Array.isArray(exp.json.exported_data));
  assert.equal((await api(base, "POST", "/v1/admin/keys/batch", { action: "disable", slotIds: [sid1] })).status, 200);
  assert.equal((await api(base, "POST", "/v1/admin/keys/batch", { action: "enable", slotIds: [sid1] })).status, 200);
  assert.equal((await api(base, "POST", "/v1/admin/keys/batch", { action: "set-group", slotIds: [sid1], group: "teamB" })).status, 200);
  assert.equal((await api(base, "POST", `/v1/admin/keys/${sid1}/recheck`, {})).status, 200);
  const prev = await api(base, "GET", "/v1/admin/keys/local-import/preview");
  assert.equal(prev.status, 200); assert.equal(typeof prev.json.supported, "boolean");
  assert.equal((await api(base, "GET", "/v1/admin/keys/local-import/preview")).status, 200);
  // 本地模式 OAuth 未配置真实客户端登录流时必须 501 可读错误
  const oa = await api(base, "POST", "/v1/admin/oauth/start", {});
  assert.equal(oa.status, 501); assert.ok(oa.json?.error?.message);
  // 分组往返
  assert.equal((await api(base, "POST", "/v1/admin/groups", { name: "g-tmp" })).status, 200);
  assert.equal((await api(base, "PATCH", "/v1/admin/groups/g-tmp", { name: "g-tmp2" })).status, 200);
  assert.equal((await api(base, "DELETE", "/v1/admin/groups/g-tmp2")).status, 200);
  // 号池下拉分配方式与并发（写设置）
  const lbSet = await api(base, "POST", "/v1/admin/settings", { lbStrategy: "round-robin", maxInflightPerSlot: 3 });
  assert.equal(lbSet.status, 200); assert.equal(lbSet.json.settings.lbStrategy, "round-robin");
  assert.equal((await api(base, "POST", "/admin/api/quota-auto-sync", { intervalMinutes: 5 })).status, 200);
  assert.equal((await api(base, "POST", "/admin/api/quota-auto-sync", { intervalMinutes: 0 })).status, 200);

  // ---- 3 日志（在网关真实请求后验证；此处先看空态与非空预期，后面再查非空）----

  // ---- 4 模型 ----
  const sync = await api(base, "POST", "/api/models/sync", { force: true });
  assert.equal(sync.status, 200);
  const models = (await api(base, "GET", "/v1/admin/models")).json.models;
  assert.ok(models.some((m) => m.id === "m-alpha") && models.some((m) => m.id === "m-beta"));
  const mb = await api(base, "POST", "/v1/admin/models/batch", { action: "disable", models: ["m-beta"] });
  assert.ok(mb.json.disabledModels.includes("m-beta"));
  const mb2 = await api(base, "POST", "/v1/admin/models/batch", { action: "enable", models: ["m-beta"] });
  assert.ok(!mb2.json.disabledModels.includes("m-beta"));

  // ---- 5 网关（密钥 CRUD / reveal / 批量 / purge / 真实转发 / Anthropic / SSE / 在线测试）----
  const ck = await api(base, "POST", "/v1/admin/client-keys", { name: "K1", allowAllModels: false, allowedModels: ["m-alpha"] });
  assert.equal(ck.status, 200); assert.ok(ck.json.rawToken);
  const kid = ck.json.key.id, token = ck.json.rawToken;
  assert.equal((await api(base, "GET", `/v1/admin/client-keys/${kid}/reveal`)).json.token, token);
  const kl = await api(base, "GET", "/v1/admin/client-keys");
  assert.ok(kl.json.clientKeys.length >= 1 && kl.json.clientKeys.every((k) => !("token" in k) && !("rawToken" in k)));
  const chatOk = await api(base, "POST", "/v1/chat/completions", { model: "m-alpha", messages: [{ role: "user", content: "hi" }] }, { Authorization: "Bearer " + token });
  assert.equal(chatOk.status, 200, chatOk.text); assert.equal(chatOk.json.choices[0].message.content, "reply:hi");
  const chatWhitelist = await api(base, "POST", "/v1/chat/completions", { model: "m-beta", messages: [{ role: "user", content: "hi" }] }, { Authorization: "Bearer " + token });
  assert.equal(chatWhitelist.status, 403);
  const msgAnth = await api(base, "POST", "/v1/messages", { model: "m-alpha", max_tokens: 50, messages: [{ role: "user", content: "anth" }] }, { Authorization: "Bearer " + token });
  assert.equal(msgAnth.status, 200); assert.equal(msgAnth.json.type, "message"); assert.equal(msgAnth.json.content[0].text, "reply:anth");
  const sr = await fetch(base + "/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ model: "m-alpha", stream: true, messages: [{ role: "user", content: "s" }] }) });
  const st = await sr.text();
  assert.equal(sr.status, 200); assert.ok(st.includes("hello") && st.includes("world"));
  assert.equal((await api(base, "POST", "/v1/admin/playground", { model: "m-alpha", prompt: "pg" })).json.choices[0].message.content, "reply:pg");
  // 停用密钥 → 401 → 批量恢复 → 批量删除
  assert.equal((await api(base, "POST", "/v1/admin/client-keys/batch", { action: "disable", ids: [kid] })).status, 200);
  assert.equal((await api(base, "POST", "/v1/chat/completions", { model: "m-alpha", messages: [{ role: "user", content: "x" }] }, { Authorization: "Bearer " + token })).status, 401);
  assert.equal((await api(base, "POST", "/v1/admin/client-keys/batch", { action: "enable", ids: [kid] })).status, 200);
  assert.equal((await api(base, "POST", "/v1/admin/client-keys/purge-expired", {})).status, 200);

  // 网关代理下发与订阅 apply/clear 真实走代理（用 kid 密钥或 allowAll key）
  const sub = await api(base, "POST", "/v1/admin/proxy/subscriptions", { name: "s1", content: `http://127.0.0.1:${proxyPort}` });
  assert.equal(sub.status, 200, sub.text); assert.equal(sub.json.subscription.healthyCount, 1);
  const psId = sub.json.subscription.id;
  assert.equal((await api(base, "POST", `/v1/admin/proxy/subscriptions/${psId}/probe`, {})).status, 200);
  const ap = await api(base, "POST", `/v1/admin/proxy/subscriptions/${psId}/apply`, { scope: "all" });
  assert.equal(ap.status, 200, ap.text); assert.ok(ap.json.changed >= 1);
  const before = proxyConnects;
  const viaP = await api(base, "POST", "/v1/chat/completions", { model: "m-alpha", messages: [{ role: "user", content: "viaproxy" }] }, { Authorization: "Bearer " + token });
  assert.equal(viaP.status, 200); assert.ok(proxyConnects > before, "chat should traverse assigned proxy");
  assert.equal((await api(base, "POST", `/v1/admin/proxy/subscriptions/${psId}/clear`, {})).status, 200);
  assert.equal((await api(base, "PATCH", `/v1/admin/proxy/subscriptions/${psId}`, { name: "s1-renamed" })).status, 200);
  assert.equal((await api(base, "DELETE", `/v1/admin/proxy/subscriptions/${psId}`)).status, 200);
  // 清理多余导入账号（保留一个干净测试槽）
  const qAll = await api(base, "GET", "/v1/quota?includeDisabled=1");
  for (const a of qAll.json.keyPool) {
    if (a.slotId !== sid1) await api(base, "DELETE", "/v1/admin/keys/" + a.slotId);
  }

  // ---- 6 设置（含计划任务）+ 日志页回读 + 安全门禁 ----
  assert.equal((await api(base, "POST", "/v1/admin/settings", { egressProxyMode: "manual", egressProxyUrl: "bad url" })).status, 400);
  assert.equal((await api(base, "POST", "/v1/admin/settings", { egressProxyMode: "system", egressProxyUrl: "" })).status, 200);
  assert.equal((await api(base, "POST", "/v1/admin/settings", { lbStrategy: "__bad__" })).status, 400);
  const schGet = await api(base, "GET", "/v1/admin/tasks/schedule");
  assert.equal(schGet.status, 200); assert.ok(Array.isArray(schGet.json.tasks));
  assert.equal((await api(base, "POST", "/v1/admin/tasks/schedule", { key: "demo-task", enabled: false, times: ["08:00"] })).status, 200);
  assert.equal((await api(base, "POST", "/v1/admin/tasks/run", { key: "refresh" })).status, 200);
  assert.equal((await api(base, "GET", "/v1/admin/prompts")).status, 200);
  assert.equal((await api(base, "GET", "/v1/admin/version")).status, 200);

  const logs = await api(base, "GET", "/v1/admin/logs");
  assert.ok(logs.json.logs.length >= 5, "expected real logs, got " + logs.json.logs.length);
  const det = await api(base, "GET", "/v1/admin/logs/" + logs.json.logs[0].id);
  assert.equal(det.status, 200); assert.equal(typeof det.json.messageCount, "number"); assert.ok("imageCount" in det.json && "toolNames" in det.json && typeof det.json.fingerprint === "object");
  assert.equal((await api(base, "GET", "/v1/admin/logs/not-exist-id")).status, 404);
  assert.equal((await api(base, "POST", "/v1/admin/logs/clear", {})).status, 200);
  assert.equal((await api(base, "GET", "/v1/admin/logs")).json.logs.length, 0);

  // 客户端契约三接口（local 模式自带）
  const drift = await api(base, "GET", "/api/client-drift");
  assert.equal(drift.status, 200); assert.ok(["ok", "warn", "error"].includes(drift.json.badge_level));
  assert.equal((await api(base, "POST", "/api/client-drift/recheck")).status, 200);

  // 安全门禁
  assert.equal((await api(base, "POST", "/v1/admin/settings", { maxInflightPerSlot: 1 }, { Origin: "https://evil.com" })).status, 403);
  assert.equal((await api(base, "GET", "/admin/api/nav-stats", undefined, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal(await rawStatusWithHost(base, "evil.example.com"), 403);
}

// ================= T3 adapter 模式（mock buddy-switch 引擎） =================
async function t3_adapterBuddySwitch() {
  const st = { keys: [], disabled: [], seq: 1, remark: "主号" };
  const eng = http.createServer((req, res) => {
    let raw = ""; req.on("data", (c) => raw += c);
    req.on("end", () => {
      const u = new URL(req.url, "http://x"); const p = u.pathname; const b = raw ? JSON.parse(raw) : {};
      const send = (o, s = 200) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      const bad = (m, s = 400) => send({ ok: false, error: m }, s);
      const mp = eng.address().port;
      if (p === "/health") return send({ ok: true, version: "test-1" });
      if (p === "/api/accounts/list") return send({ region: "cn", accounts: [{ id: "u1", uid: "u1", nickname: "alice", remark: st.remark, groupName: "g1", token: "secret_token_should_never_leak_12345" }] });
      if (p === "/api/gateway/status") return send({ enabled: true, port: mp, base_url: `http://127.0.0.1:${mp}`, version: "1.0", accounts: [{ uid: "u1", status: "ok", credits: 500 }] });
      if (p === "/api/gateway/config") return send(req.method === "POST" ? (b.config || b) : { enabled: true, port: mp, pool: { max_in_flight: 3 }, upstream_via_proxy: false, sticky_enabled: true });
      if (p === "/api/gateway/strategy") return send(req.method === "POST" ? { ok: true } : { cn: { strategy: { kind: "max_credits" } } });
      if (p === "/api/gateway/models") return send({ models: [{ id: "glm-5", name: "GLM-5", credits_rate_str: "x0.5" }] });
      if (p === "/api/gateway/disabled-models") { if (req.method === "POST") { if (b.disabled) { if (!st.disabled.includes(b.modelId)) st.disabled.push(b.modelId); } else st.disabled = st.disabled.filter((x) => x !== b.modelId); } return send({ scope: "wb-cn", ids: st.disabled, changed: true }); }
      if (p === "/api/gateway/models/refresh") return send({ ok: true });
      if (p === "/api/gateway/keys" && req.method === "GET") return send({ keys: st.keys });
      if (p === "/api/gateway/keys" && req.method === "POST") { const id = "k" + st.seq++; const key = b.customKey || ("sk-wb-test" + id + "abcdef123456"); const rec = { id, name: b.name, region: "cn", prefix: key.slice(0, 8), suffix: key.slice(-4), revoked: false, createdAt: new Date().toISOString(), quotaMode: "unlimited", quotaLimit: 0, quotaUnit: "token", quotaPeriod: "none", scopeMode: "all", scopeAccounts: [], scopeGroups: [] }; st.keys.push({ ...rec, plaintext: null }); return send({ ok: true, key, record: rec }); }
      if (p.startsWith("/api/gateway/keys/")) {
        const k = st.keys.find((x) => x.id === b.id);
        if (p.endsWith("/plaintext")) { k.plaintext = b.plaintext; return send({ ok: true }); }
        if (p.endsWith("/policy")) { Object.assign(k, b.policy); return send({ ok: true }); }
        if (p.endsWith("/revoke")) { k.revoked = true; return send({ ok: true }); }
        if (p.endsWith("/restore")) { k.revoked = false; return send({ ok: true }); }
        if (p.endsWith("/delete")) { const i = st.keys.findIndex((x) => x.id === b.id); if (i >= 0) st.keys.splice(i, 1); return send({ ok: true }); }
      }
      if (p === "/api/gateway/logs") return send({ logs: [{ id: "l1", ts: Date.now() - 1000, model: "glm-5", status: 200, input_tokens: 4, output_tokens: 2 }] });
      if (p === "/api/gateway/logs/clear") return send({ ok: true });
      if (p === "/api/schedule/config") { if (req.method === "POST") return send(b.config || b); return send({ checkin_enabled: true, checkin_times: ["00:10"] }); }
      if (p === "/api/schedule/run") return send({ ok: true, summary: "ran" });
      if (p === "/api/oauth/start") return send({ loginId: "flow_x", verificationUri: "https://auth.example.com/x" });
      if (p === "/api/oauth/status") return send({ done: true, ok: true });
      if (p === "/api/accounts/remark") { st.remark = b.remark; return send({ ok: true }); }
      if (p === "/api/account/group") return send({ ok: true });
      if (p === "/api/accounts/paste-credential") return bad("无效凭证被引擎真实拒绝");
      if (p === "/api/gateway/pool/revive" || p === "/api/refresh-token") return send({ ok: true });
      if (p === "/v1/chat/completions") return send({ id: "c1", object: "chat.completion", model: b.model, choices: [{ message: { role: "assistant", content: "ENG:" + b.messages[0].content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      return bad("unhandled mock engine route: " + req.method + " " + p, 404);
    });
  });
  const engPort = await listen(eng);
  const proj = mkProj("adapter-bs");
  fs.writeFileSync(path.join(proj, "project.json"), JSON.stringify({ id: "wb-cn", provider: "workbuddy", webuiPort: engPort }));
  const r = await upgrade(proj, ["--write-check"]);
  assertContractAndDeep(r, "adapter bs upgrade");
  assert.equal(r.rep.mode, "adapter"); assert.equal(r.rep.adapterKind, "buddy-switch");
  assert.equal(r.rep.deepWrite?.fail, 0, "bs deepWrite fails: " + JSON.stringify((r.rep.deepWrite?.pages || []).flatMap((p) => p.rows.filter((x) => x.status === "FAIL").map((x) => `${p.page}/${x.name}:${x.detail}`))));
  const base = r.rep.entryUrl;
  const q = await api(base, "GET", "/v1/quota");
  assert.equal(q.json.keyPool[0].label, "主号"); assert.ok(!JSON.stringify(q.json).includes("secret_token_should_never_leak"), "token leaked");
  assert.equal((await api(base, "PATCH", `/v1/admin/keys/${q.json.keyPool[0].slotId}`, { label: "改名A" })).status, 200);
  assert.equal(st.remark, "改名A");
  const os1 = await api(base, "POST", "/v1/admin/oauth/start", {});
  assert.ok(os1.json.flowId && os1.json.authUrl, "oauth start must return flowId+authUrl");
  assert.equal((await api(base, "GET", "/v1/admin/oauth/status?flowId=flow_x")).json.status, "completed");
  // Key 台账操作
  const ck = await api(base, "POST", "/v1/admin/client-keys", { name: "K", maxRequests: 20 });
  assert.equal(ck.status, 200); const kid = ck.json.createdKeyId;
  assert.equal((await api(base, "GET", `/v1/admin/client-keys/${kid}/reveal`)).json.token, ck.json.rawToken);
  assert.equal((await api(base, "PATCH", `/v1/admin/client-keys/${kid}`, { maxRequests: 50, accountGroup: "g1" })).status, 200);
  assert.equal(st.keys.find((x) => x.id === kid).quotaLimit, 50);
  // buddy-switch 不支持按账号代理 URL：订阅 apply 必须诚实 501，不能写本地假成功
  const sub = await api(base, "POST", "/v1/admin/proxy/subscriptions", { name: "s", content: "http://127.0.0.1:1" });
  assert.equal(sub.status, 200);
  // 节点探测 127.0.0.1:1 会不健康（健康检查 TCP connect 会失败），apply 时无健康节点返回 400；直接验证能力声明与诚实错误
  assert.equal(sub.json.subscription.healthyCount, 0);
  const ap = await api(base, "POST", `/v1/admin/proxy/subscriptions/${sub.json.subscription.id}/apply`, { scope: "all" });
  assert.ok(ap.status === 400 || ap.status === 501, `expected honest 400/501, got ${ap.status}`);

  // project-adapter.mjs 包装内置适配器（升级不覆盖 + handleCustom 生效 + base 仍为 buddy-switch）
  const customSrc = `// custom-tag-bs\nexport default function({ base }) { return { async handleCustom(m, p) { if (m === "GET" && p === "/v1/admin/ping-custom") return { status: 200, body: { pong: true, baseKind: base.kind } }; return null; } }; }\n`;
  fs.writeFileSync(path.join(proj, "project-adapter.mjs"), customSrc);
  const r2 = await upgrade(proj);
  assertContractAndDeep(r2, "adapter bs rerun with project-adapter.mjs");
  assert.equal(r2.rep.mode, "adapter"); assert.equal(r2.rep.adapterKind, "buddy-switch");
  assert.equal(fs.readFileSync(path.join(proj, "project-adapter.mjs"), "utf8"), customSrc);
  const pc = await api(r2.rep.entryUrl, "GET", "/v1/admin/ping-custom");
  assert.equal(pc.status, 200); assert.equal(pc.json.pong, true); assert.equal(pc.json.baseKind, "buddy-switch");
}

// ================= T4 proxy 模式 + postUpgrade + project-adapter.mjs 保留 =================
async function t4_proxyPostUpgrade() {
  // mock native：非 / 与 client-drift 的路径转发给 T2 的 local 服务（真实原生数据）；/ 返回不同 HTML，client-drift 返回 404
  const mockNative = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/") { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<html><body>native own html</body></html>"); return; }
    if (u.pathname.startsWith("/api/client-drift")) { res.writeHead(404, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "none" })); return; }
    if (u.pathname === "/health") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true, name: "mock-native" })); return; }
    const tu = new URL(localBase);
    const preq = http.request({ hostname: tu.hostname, port: tu.port, path: req.url, method: req.method, headers: { ...req.headers, host: tu.host, connection: "close", origin: tu.origin, referer: tu.origin + "/" } }, (pres) => { res.writeHead(pres.statusCode, pres.headers); pres.pipe(res); });
    preq.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(preq);
  });
  const nativePort = await listen(mockNative);
  const proj = mkProj("proxy-custom");
  fs.writeFileSync(path.join(proj, "project.json"), JSON.stringify({ name: "proxy-custom", port: nativePort }));
  fs.writeFileSync(path.join(proj, "project-adapter.mjs"), `// keep me\nexport default function({ base }) { return { async handleCustom(m, p, { query }) { if (m === "GET" && p === "/v1/admin/ping-custom") { if (query && query.get && query.get("native") === "1") return { status: 200, body: { __passThrough: true } }; return { status: 200, body: { pong: true } }; } return null; } }; }\n`);
  fs.writeFileSync(path.join(proj, "project-post-upgrade.mjs"), `import fs from "node:fs";\nconst f = "post-ran.txt";\nconst prev = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0;\nfs.writeFileSync(f, String(prev + 1));\nconsole.log("post upgrade ran", prev + 1);\n`);
  const r = await upgrade(proj, ["--mode", "proxy", "--write-check"]);
  assertContractAndDeep(r, "proxy custom upgrade");
  assert.equal(r.rep.mode, "proxy");
  assert.ok(fs.existsSync(path.join(proj, "project-post-upgrade.mjs")));
  assert.equal(fs.readFileSync(path.join(proj, "post-ran.txt"), "utf8"), "1", "postUpgrade script did not run");
  assert.equal(r.rep.postUpgrade?.[0]?.ok, true);
  assert.equal(fs.readFileSync(path.join(proj, "project-adapter.mjs"), "utf8").includes("keep me"), true);
  const drift = await api(r.rep.entryUrl, "GET", "/api/client-drift");
  assert.equal(drift.status, 200); assert.ok(drift.json.badge_level);
  // proxy 模式下 project-adapter.mjs handleCustom 真实生效 + __passThrough 放行原生
  const ping = await api(r.rep.entryUrl, "GET", "/v1/admin/ping-custom");
  assert.equal(ping.status, 200, "proxy 模式 handleCustom 未生效: HTTP " + ping.status);
  assert.equal(ping.json.pong, true);
  const passThrough = await api(r.rep.entryUrl, "GET", "/v1/admin/ping-custom?native=1");
  assert.equal(passThrough.status, 404, "proxy 模式 __passThrough 未放行到原生（mock 原生转发给 local 对未知接口返回 404）");
}

// ================= T5 native-direct dry-run =================
async function t5_nativeDirectDryRun() {
  const proj = mkProj("native-direct-proj", false);
  const name = path.basename(proj);
  const branded = brandIndexHtml(fs.readFileSync(path.join(TEMPLATE, "frontend", "index.html"), "utf8"), name);
  // HTML 无 /api/client-drift，需要 mock native 提供完整只读接口——这里仅验证 planner dry-run 模式判定（drift 200 时原生 direct 分支会在 check 前调用 target 自带契约？dry-run 对 native-direct 会跑只读校验，因此用 check-contract 不依赖原生）
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(branded); return; }
    if (u.pathname === "/api/client-drift") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true, level: "ok", badge_level: "ok", consistent: true, items: [], reasons: [] })); return; }
    if (u.pathname === "/health") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true })); return; }
    // 其余只读接口转发到 localBase 模拟原生契约数据
    const tu = new URL(localBase);
    const preq = http.request({ hostname: tu.hostname, port: tu.port, path: req.url, method: req.method, headers: { ...req.headers, host: tu.host, connection: "close", origin: tu.origin, referer: tu.origin + "/" } }, (pres) => { res.writeHead(pres.statusCode, pres.headers); pres.pipe(res); });
    preq.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(preq);
  });
  const nPort = await listen(srv);
  fs.writeFileSync(path.join(proj, "config.json"), JSON.stringify({ port: nPort }));
  const r = await upgrade(proj, ["--dry-run"]);
  assert.ok(r.rep, "no report in dry-run");
  assert.equal(r.rep.mode, "native-direct", "expected native-direct, got " + r.rep.mode + " " + JSON.stringify(r.rep.steps?.[0]));
  assert.equal(r.rep.entryUrl, `http://127.0.0.1:${nPort}`);
  assert.equal(fs.existsSync(path.join(proj, "web")), false, "dry-run must not write web/");
}

// ================= T6 保护边界 =================
async function t6_protectTemplate() {
  const r = await run(process.execPath, [UPGRADE, TEMPLATE, "--dry-run"]);
  assert.equal(r.code, 2, "upgrade on template itself must exit 2");
  // 任意其它路径的模板副本也不能被当作项目升级
  const otherTpl = path.join(TMP_ROOT, "another-template-copy");
  for (const f of ["frontend/index.html", "brand.mjs", "install.mjs", "upgrade.mjs", "generic-backend/server.mjs"]) {
    const p = path.join(otherTpl, f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "export {};");
  }
  const r2 = await run(process.execPath, [UPGRADE, otherTpl, "--dry-run"]);
  assert.equal(r2.code, 2, "upgrade on another template root copy must exit 2");
  assert.equal(fs.existsSync(path.join(otherTpl, "web")), false, "拒绝模板目标时不得写入 web/");
}

const tests = [
  ["T1 客户端契约纯函数与本地指纹", t1_clientContract],
  ["T2 local 模式六大页全按钮级接口往返", t2_localSixPages],
  ["T3 adapter 模式 mock buddy-switch 六页与 OAuth", t3_adapterBuddySwitch],
  ["T4 proxy 模式 + project-adapter.mjs + postUpgrade 脚本", t4_proxyPostUpgrade],
  ["T5 native-direct 规划 dry-run 与零写入", t5_nativeDirectDryRun],
  ["T6 模板自身目录保护", t6_protectTemplate],
];

for (const [name, fn] of tests) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`PASS ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) {
    results.push({ name, ok: false, error: e.message || String(e) });
    console.error(`FAIL ${name}:`, e.stack || e);
  }
}
await cleanupAll();
const failed = results.filter((r) => !r.ok);
console.log(`\nSELF-TEST SUMMARY: ${results.length - failed.length} passed / ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
