#!/usr/bin/env node
/**
 * 面向「几十个项目、跨机器/跨目录、并发升级、故障注入」的挑毛病审查测试集（全部在 OS Temp 隔离执行，绝不碰真实项目）。
 *
 *   S1 批量并发升级 12 个项目（中文/空格目录名）+ 非项目目录过滤 + 端口两两不同 + 12 个侧车同时在线跑六页验收
 *   S2 同名不同父目录项目隔离 + 同一项目并发双升级串行互斥 + 外部进程占用端口自动避让且不杀外部进程
 *   S3 自包含升级入口：原模板移动位置、原模板路径彻底失效后，仅靠项目内 tools/blueprint 仍能「升级」成功
 *   S4 local 模式 project-adapter.mjs 生效 / modeLocked 不漂移 / 未捕获异步拒绝不杀侧车 / 坏语法 fail-closed 且可热恢复
 *   S5 数据并发合并（refreshQuotas 探测期间增删改账号不丢不回滚）/ 并发设置合并不丢字段 / 禁用不存在模型不污染
 *   S6 流式长流不被总超时掐断 / 真断流按空闲超时报错 / >2MB chunked / proxy SSE 客户端断开立即关上游（含静默断流后立即断开）
 *   S7 离线 proxy/native-direct 不降级 local、代理链拒绝、--mode auto 解锁、兄弟项目离线持久端口避让、非法端口/容器拒绝
 *   S8 旧版 AGENTS 钩子清理并保留项目补充段落（二次幂等）+ 无 project.json 的 buddy-switch.exe 实例离线识别脚本引擎端口
 *   S9 断电/跨机残留 .upgrade.lock（活 PID 复用/异机锁秒级回收）+ 损坏 console.config.json 恢复 + 内嵌缓存不污染 templateRoot
 *   S10 --write 验收绝不误删既有真实密钥（stubborn 引擎不返回 id 时零 DELETE）+ 真实 local 写往返零 dc-test 残留
 *
 * 用法：node tests/scale-audit-test.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { copyTreeSafe } from "../install.mjs";
import { Store } from "../generic-backend/lib/store.mjs";
import { createLocalAdapter } from "../generic-backend/lib/local-adapter.mjs";
import { rawHttpRequest, httpJson } from "../generic-backend/lib/http-proxy.mjs";
import { runDeepCheck } from "../deep-check.mjs";

const TEMPLATE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "scale-audit-"));
const knownSidecarPids = new Set();
const mockServers = [];
const results = [];

function cleanEnv() {
  const env = { ...process.env, NODE_OPTIONS: "" };
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  else delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
function runProc(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd: opts.cwd || TEMPLATE, env: { ...cleanEnv(), ...(opts.env || {}) }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "";
    c.stdout.on("data", (d) => { if (out.length < 32 * 1024 * 1024) out += d.toString(); });
    c.stderr.on("data", (d) => { if (err.length < 8 * 1024 * 1024) err += d.toString(); });
    const t = setTimeout(() => { try { process.kill(c.pid, "SIGKILL"); } catch {} }, opts.timeoutMs || 300000);
    c.on("close", (code) => { clearTimeout(t); resolve({ status: code, stdout: out, stderr: err }); });
  });
}
function httpReq(method, urlStr, body, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const u = new URL(urlStr);
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, agent: false, timeout: timeoutMs, headers: {
      "X-Console-CSRF": "1", "Content-Type": "application/json", Connection: "close", Accept: "application/json",
      ...(payload ? { "Content-Length": payload.length } : {}),
    } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ status: 0, text: "", json: null, error: e.message }));
    req.end(payload || undefined);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function listen(srv) {
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => { mockServers.push(srv); r(srv.address().port); }));
}
async function trackHealthPids() {
  // 记录本测试根内所有侧车 PID 以便结束时兜底清理
  for (const pfPath of collectPidFiles(TMP_ROOT)) {
    try {
      const pf = JSON.parse(fs.readFileSync(pfPath, "utf8"));
      if (pf && pf.pid && normUnderTmp(pf.root)) knownSidecarPids.add(Number(pf.pid));
    } catch {}
  }
}
function normUnderTmp(p) { try { return path.resolve(String(p)).toLowerCase().startsWith(TMP_ROOT.toLowerCase() + path.sep); } catch { return false; } }
function collectPidFiles(dir, depth = 0) {
  const out = [];
  if (depth > 6) return out;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (e.isDirectory()) {
      if (["node_modules", ".git"].includes(e.name)) continue;
      out.push(...collectPidFiles(path.join(dir, e.name), depth + 1));
    } else if (e.name === "console.pid") out.push(path.join(dir, e.name));
  }
  return out;
}
function cleanupKillSync() {
  for (const p of collectPidFiles(TMP_ROOT)) {
    try {
      const pf = JSON.parse(fs.readFileSync(p, "utf8"));
      if (pf && pf.pid && normUnderTmp(pf.root)) knownSidecarPids.add(Number(pf.pid));
    } catch {}
  }
  for (const pid of knownSidecarPids) {
    try {
      if (process.platform === "win32") spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      else process.kill(pid, "SIGKILL");
    } catch {}
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
}
process.on("exit", () => {
  for (const pid of knownSidecarPids) { try { process.kill(pid, "SIGKILL"); } catch {} }
});

async function runCase(name, fn, maxMs = 180000) {
  const t0 = Date.now();
  try {
    let timer;
    try {
      await Promise.race([
        fn(),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`用例超时 ${maxMs}ms 未完成`)), maxMs); }),
      ]);
    } finally { clearTimeout(timer); }
    results.push({ name, ok: true });
    console.log(`[PASS] ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) {
    results.push({ name, ok: false, error: e.stack || String(e) });
    console.error(`[FAIL] ${name}: ${e.stack || e}`);
  }
}

async function upgradeProj(dir, extraArgs = [], opts = {}) {
  const r = await runProc(process.execPath, [path.join(opts.upgradeDir || TEMPLATE, "upgrade.mjs"), dir, "--json", ...extraArgs], { cwd: opts.cwd || TEMPLATE, timeoutMs: 240000 });
  let j = null; try { j = JSON.parse(r.stdout); } catch {}
  assert.ok(j, `upgrade 无 JSON 输出: ${r.stderr.slice(0, 300)} ${r.stdout.slice(0, 300)}`);
  return { code: r.status, rep: j, raw: r };
}

// ---------------- S1 ----------------
async function s1Batch12() {
  const batchRoot = path.join(TMP_ROOT, "batch root");
  fs.mkdirSync(batchRoot, { recursive: true });
  const names = ["项目 01", "项目 02", "proj-03 alpha", "proj-04", "项目 05", "proj-06 beta", "proj-07", "项目 08", "proj-09", "proj-10 gamma", "项目 11", "proj-12"];
  for (const n of names) {
    const d = path.join(batchRoot, n);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "p" }));
  }
  // 非项目目录干扰：绝不能被升级
  for (const junk of ["docs", "tools", "reports", "backups", "backup_before_manual"]) {
    fs.mkdirSync(path.join(batchRoot, junk), { recursive: true });
    fs.writeFileSync(path.join(batchRoot, junk, "note.txt"), "do not touch");
  }
  const r = await runProc(process.execPath, [path.join(TEMPLATE, "unify.mjs"), "apply", "--root", batchRoot, "--concurrency", "4"], { timeoutMs: 420000 });
  assert.equal(r.status, 0, `unify apply 非零退出: ${r.stdout.slice(-1200)} ${r.stderr.slice(-500)}`);
  for (const junk of ["docs", "tools", "reports", "backups", "backup_before_manual"]) {
    assert.ok(!fs.existsSync(path.join(batchRoot, junk, "generic-backend")), `非项目目录 ${junk} 被误升级`);
  }
  const ports = new Set(), pids = new Set();
  for (const n of names) {
    const d = path.join(batchRoot, n);
    const cfg = JSON.parse(fs.readFileSync(path.join(d, "console.config.json"), "utf8"));
    assert.equal(cfg.mode, "local", `${n} 应为 local，实际 ${cfg.mode}`);
    assert.ok(!ports.has(cfg.port), `端口冲突: ${cfg.port}`);
    ports.add(cfg.port);
    const h = await httpReq("GET", `http://127.0.0.1:${cfg.port}/health`);
    assert.equal(h.status, 200, `${n} 侧车 health 失败`);
    assert.equal(path.resolve(h.json.root), path.resolve(d), `${n} health root 不匹配`);
    assert.ok(!pids.has(h.json.pid), `${n} 与其它项目共用 PID ${h.json.pid}`);
    pids.add(h.json.pid);
    knownSidecarPids.add(h.json.pid);
    const agents = fs.readFileSync(path.join(d, "AGENTS.md"), "utf8");
    assert.ok(agents.includes("tools/blueprint/upgrade.mjs"), `${n} AGENTS 钩子未指向内嵌稳定入口`);
    assert.ok(!agents.includes(TEMPLATE.replace(/\//g, path.sep)), `${n} AGENTS 钩子写死了原模板绝对路径`);
    assert.ok(fs.existsSync(path.join(d, "tools", "blueprint", "upgrade.mjs")), `${n} 缺少内嵌升级脚本`);
  }
  const v = await runProc(process.execPath, [path.join(TEMPLATE, "unify.mjs"), "verify", "--root", batchRoot, "--concurrency", "4"], { timeoutMs: 300000 });
  assert.equal(v.status, 0, `12 项目同时在线六页 verify 失败: ${v.stdout.slice(-2000)}`);
  assert.ok(v.stdout.includes("FAIL 0"), "verify 输出未见 FAIL 0");
}

// ---------------- S2 ----------------
async function s2IsolationAndConcurrency() {
  const dA = path.join(TMP_ROOT, "parentA", "same-name");
  const dB = path.join(TMP_ROOT, "parentB", "same-name");
  fs.mkdirSync(dA, { recursive: true }); fs.mkdirSync(dB, { recursive: true });
  const ua = await upgradeProj(dA); assert.equal(ua.code, 0, JSON.stringify(ua.rep.steps.filter((s) => s.status === "FAIL")));
  const ub = await upgradeProj(dB); assert.equal(ub.code, 0);
  const aPidBefore = ua.rep.sidecarPid, aPort = ua.rep.consolePort;

  // 同时对 B 发起两个升级进程：必须串行排队成功，且绝不影响 A
  const [r1, r2] = await Promise.all([
    runProc(process.execPath, [path.join(TEMPLATE, "upgrade.mjs"), dB, "--json"], { timeoutMs: 240000 }),
    runProc(process.execPath, [path.join(TEMPLATE, "upgrade.mjs"), dB, "--json"], { timeoutMs: 240000 }),
  ]);
  assert.equal(r1.status, 0, `并发升级 B#1 失败: ${r1.stdout.slice(-600)}`);
  assert.equal(r2.status, 0, `并发升级 B#2 失败: ${r2.stdout.slice(-600)}`);
  assert.ok(!fs.existsSync(path.join(dB, ".upgrade.lock")), ".upgrade.lock 未释放");
  const bCfg = JSON.parse(fs.readFileSync(path.join(dB, "console.config.json"), "utf8"));
  const hb = await httpReq("GET", `http://127.0.0.1:${bCfg.port}/health`);
  assert.equal(hb.status, 200); assert.equal(hb.json.pid, hb.json.pid);
  knownSidecarPids.add(hb.json.pid);
  assert.notEqual(path.resolve(bCfg.root || dB), path.resolve(dA));
  const ha = await httpReq("GET", `http://127.0.0.1:${aPort}/health`);
  assert.equal(ha.status, 200, "A 的侧车被并发升级 B 误伤停止");
  assert.equal(ha.json.pid, aPidBefore, "A 的侧车 PID 被替换（发生了跨目录误杀/重启）");

  // 外部非本项目 HTTP 服务占用 B 当前声明端口：升级 B 改配置端口时不得杀外部服务
  const foreign = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("foreign-ok"); });
  const foreignPort = await listen(foreign);
  const dC = path.join(TMP_ROOT, "occupied-port-proj");
  fs.mkdirSync(dC, { recursive: true });
  fs.writeFileSync(path.join(dC, "package.json"), "{}");
  fs.writeFileSync(path.join(dC, "console.config.json"), JSON.stringify({ mode: "local", port: foreignPort }));
  const uc = await upgradeProj(dC);
  assert.equal(uc.code, 0);
  assert.notEqual(uc.rep.consolePort, foreignPort, "占用的外部端口未被避让");
  const fAfter = await httpReq("GET", `http://127.0.0.1:${foreignPort}/`);
  assert.equal(fAfter.status, 200); assert.equal(fAfter.text, "foreign-ok", "外部进程被误杀或改写");
  knownSidecarPids.add(uc.rep.sidecarPid);
}

// ---------------- S3 ----------------
async function s3SelfContainedAfterTemplateMove() {
  const tplCopy1 = path.join(TMP_ROOT, "模板 副本 A");
  fs.mkdirSync(tplCopy1, { recursive: true });
  for (const f of ["upgrade.mjs", "install.mjs", "brand.mjs", "deep-check.mjs"]) fs.copyFileSync(path.join(TEMPLATE, f), path.join(tplCopy1, f));
  copyTreeSafe(path.join(TEMPLATE, "frontend"), path.join(tplCopy1, "frontend"), { pruneStale: true });
  copyTreeSafe(path.join(TEMPLATE, "backend-contract"), path.join(tplCopy1, "backend-contract"), { pruneStale: true });
  copyTreeSafe(path.join(TEMPLATE, "generic-backend"), path.join(tplCopy1, "generic-backend"), { skipNames: new Set(["data", "logs", "node_modules"]), pruneStale: true });

  const projM = path.join(TMP_ROOT, "selfcontained proj");
  fs.mkdirSync(projM, { recursive: true });
  fs.writeFileSync(path.join(projM, "package.json"), "{}");
  const first = await upgradeProj(projM, [], { upgradeDir: tplCopy1 });
  assert.equal(first.code, 0, `首次模板副本升级失败: ${JSON.stringify(first.rep.steps.filter((s) => s.status === "FAIL"))}`);
  const portBefore = first.rep.consolePort;
  knownSidecarPids.add(first.rep.sidecarPid);

  // 1a) 原模板整个文件夹挪到别的位置改名（尚未运行新位置模板）→ 内嵌 upgrade.mjs 用自包含缓存兜底，照样升级成功且端口不变
  const tplMoved = path.join(TMP_ROOT, "已挪位置 模板 B");
  fs.renameSync(tplCopy1, tplMoved);
  const r2 = await runProc(process.execPath, [path.join(projM, "tools", "blueprint", "upgrade.mjs"), projM, "--json"], { cwd: os.tmpdir(), timeoutMs: 240000 });
  const j2 = JSON.parse(r2.stdout || "{}");
  assert.equal(r2.status, 0, `模板移动后内嵌兜底升级失败: ${r2.stderr.slice(-400)} ${JSON.stringify(j2.steps?.filter((s) => s.status === "FAIL") || r2.stdout.slice(-500))}`);
  assert.equal(j2.consolePort, portBefore, "移动后升级端口漂移");
  knownSidecarPids.add(j2.sidecarPid);

  // 1b) 用户从挪到新位置的模板跑一次升级 → 重新绑定新模板位置并刷新项目内嵌缓存
  const r2b = await runProc(process.execPath, [path.join(tplMoved, "upgrade.mjs"), projM, "--json"], { cwd: os.tmpdir(), timeoutMs: 240000 });
  const j2b = JSON.parse(r2b.stdout || "{}");
  assert.equal(r2b.status, 0, `新位置模板升级失败: ${r2b.stderr.slice(-400)}`);
  assert.equal(j2b.templateRoot, tplMoved, "未重新绑定新位置模板");
  const cfgRelinked = JSON.parse(fs.readFileSync(path.join(projM, "console.config.json"), "utf8"));
  assert.equal(cfgRelinked.templateRoot, tplMoved);
  knownSidecarPids.add(j2b.sidecarPid);

  // 2) 让记录的原模板路径彻底失效（临时改名藏起来模拟原路径不存在/另一台电脑无此盘符路径）→ 内嵌离线缓存独立升级
  const tplHidden = path.join(TMP_ROOT, "hidden-away-tpl");
  fs.renameSync(tplMoved, tplHidden);
  const cfgNow = JSON.parse(fs.readFileSync(path.join(projM, "console.config.json"), "utf8"));
  cfgNow.templateRoot = path.join("Z:", "nonexistent-drive", "template"); // 模拟换机后旧盘符路径完全不存在
  fs.writeFileSync(path.join(projM, "console.config.json"), JSON.stringify(cfgNow, null, 2));
  const r3 = await runProc(process.execPath, [path.join(projM, "tools", "blueprint", "upgrade.mjs"), projM, "--json"], { cwd: os.tmpdir(), timeoutMs: 240000 });
  const j3 = JSON.parse(r3.stdout || "{}");
  assert.equal(r3.status, 0, `模板路径彻底失效后自包含升级失败: ${r3.stderr.slice(-400)} ${r3.stdout.slice(-600)}`);
  assert.equal(j3.consolePort, portBefore, "自包含离线升级端口漂移");
  assert.equal(j3.mode, "local");
  knownSidecarPids.add(j3.sidecarPid);
  fs.renameSync(tplHidden, tplMoved); // 恢复以便清理统计
}

// ---------------- S4 ----------------
async function s4RuntimeResilience() {
  // mock native：用于测试 modeLocked 不被原生干扰
  const nativeHtml = fs.readFileSync(path.join(TEMPLATE, "frontend", "index.html"));
  const mn = http.createServer((req, res) => {
    if (req.url === "/") { res.writeHead(200, { "Content-Type": "text/html" }); res.end(nativeHtml); return; }
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url.startsWith("/v1/admin/overview")) return res.end(JSON.stringify({ object: "overview", totals: { requests: 0 }, trend: [] }));
    res.end("{}");
  });
  const mnPort = await listen(mn);

  const dL = path.join(TMP_ROOT, "local-custom proj");
  fs.mkdirSync(dL, { recursive: true });
  fs.writeFileSync(path.join(dL, "package.json"), "{}");
  const r0 = await upgradeProj(dL, ["--mode", "local"]);
  assert.equal(r0.code, 0);
  assert.equal(r0.rep.mode, "local");
  const cfgL = JSON.parse(fs.readFileSync(path.join(dL, "console.config.json"), "utf8"));
  assert.equal(cfgL.modeLocked, true, "--mode local 未写入 modeLocked");
  knownSidecarPids.add(r0.rep.sidecarPid);
  const base = `http://127.0.0.1:${cfgL.port}`;

  // local 模式下 project-adapter.mjs 的 handleCustom 与方法覆写 + this.profile 绑定
  fs.writeFileSync(path.join(dL, "project-adapter.json"), JSON.stringify({ kind: "local", customTag: "profile-tag-42" }));
  fs.writeFileSync(path.join(dL, "project-adapter.mjs"), [
    "export default {",
    "  async handleCustom(method, p) {",
    "    if (p === '/api/my-local-hook') return { ok: true, tag: this.profile?.customTag, baseKind: this.base?.kind };",
    "    return null;",
    "  },",
    "  async getModels() {",
    "    const orig = await this.base.getModels();",
    "    return { ...orig, models: [...(orig.models || []), { id: 'custom-extra-model', displayName: '自定义模型', enabled: true, pool: 'custom' }] };",
    "  },",
    "  async customAsyncBoom() {",
    "    setTimeout(() => { Promise.reject(new Error('async-boom-injection')); }, 20);",
    "    return { ok: true, scheduled: true };",
    "  },",
    "  async handleCustomExtra() {},",
    "};",
    "",
  ].join("\n"));
  // 追加一个异步异常触发路由：借 handleCustom 内设置定时器直接测进程级兜底
  fs.writeFileSync(path.join(dL, "project-adapter.mjs"), [
    "export default {",
    "  async handleCustom(method, p) {",
    "    if (p === '/api/my-local-hook') return { ok: true, tag: this.profile?.customTag, baseKind: this.base?.kind };",
    "    if (p === '/api/trigger-async-boom') { setTimeout(() => { Promise.reject(new Error('async-boom-injection')); }, 20); return { ok: true, fired: true }; }",
    "    return null;",
    "  },",
    "  async getModels() {",
    "    const orig = await this.base.getModels();",
    "    return { ...orig, models: [...(orig.models || []), { id: 'custom-extra-model', displayName: '自定义模型', enabled: true, pool: 'custom' }] };",
    "  },",
    "};",
    "",
  ].join("\n"));

  const hook1 = await httpReq("GET", `${base}/api/my-local-hook`);
  assert.equal(hook1.status, 200, `local 模式 handleCustom 未生效: HTTP ${hook1.status} ${hook1.text.slice(0, 200)}`);
  assert.equal(hook1.json.tag, "profile-tag-42", "this.profile 绑定错误（拿到 undefined 或其它值）");
  const m1 = await httpReq("GET", `${base}/v1/admin/models`);
  assert.ok(m1.json.models.some((m) => m.id === "custom-extra-model"), "local 模式 project-adapter 方法覆写未生效");

  // 注入未捕获 Promise 拒绝后，侧车进程必须仍然存活并正常服务
  const boom = await httpReq("POST", `${base}/api/trigger-async-boom`, {});
  assert.equal(boom.status, 200);
  await sleep(400);
  const alive = await httpReq("GET", `${base}/health`);
  assert.equal(alive.status, 200, "未捕获 Promise 拒绝把侧车进程杀死了！");
  assert.equal(alive.json.pid, r0.rep.sidecarPid, "侧车发生了重启而非保持原进程运行");

  // modeLocked 保护：项目里即使写了 config.json 指向运行中的原生端口，普通升级也不应把锁定的 local 改成 proxy
  fs.writeFileSync(path.join(dL, "config.json"), JSON.stringify({ port: mnPort }));
  const rLock = await upgradeProj(dL);
  assert.equal(rLock.code, 0, JSON.stringify(rLock.rep.steps.filter((s) => s.status === "FAIL")));
  assert.equal(rLock.rep.mode, "local", "modeLocked=true 的项目被自动模式覆盖成非 local");
  knownSidecarPids.add(rLock.rep.sidecarPid);

  // 对照：未锁定的空项目有 config.json 声明 native 端口时，auto 能自动发现为 proxy/native-direct（验证收紧后的脚本端口探测仍能找到显式 config.json 原生）
  const dAuto = path.join(TMP_ROOT, "auto-native-discover");
  fs.mkdirSync(dAuto, { recursive: true });
  fs.writeFileSync(path.join(dAuto, "package.json"), "{}");
  fs.writeFileSync(path.join(dAuto, "config.json"), JSON.stringify({ port: mnPort }));
  const rAuto = await upgradeProj(dAuto, ["--no-start"]); // 仅验证模式判定，避免 mock 原生不全导致六页 FAIL
  assert.equal(rAuto.code, 0, JSON.stringify(rAuto.rep.steps.filter((s) => s.status === "FAIL")));
  assert.ok(["proxy", "native-direct"].includes(rAuto.rep.mode), `auto 模式未识别 config.json 声明的原生: ${rAuto.rep.mode}`);

  // 坏语法 project-adapter.mjs：fail-closed 返回 500，绝不假成功，也不让侧车崩溃；修好后热加载恢复
  fs.writeFileSync(path.join(dL, "project-adapter.mjs"), "export default { broken syntax !!!");
  await sleep(150);
  const badRes = await httpReq("GET", `${base}/v1/admin/models`);
  assert.equal(badRes.status, 500, `坏语法微调文件应返回 500，实际 ${badRes.status}`);
  const stillAlive = await httpReq("GET", `${base}/health`);
  assert.equal(stillAlive.status, 200, "坏微调文件导致侧车崩溃");
  fs.writeFileSync(path.join(dL, "project-adapter.mjs"), "export default { async getModels() { return { models: [], disabledModels: [] }; } };\n");
  await sleep(200);
  const recovered = await httpReq("GET", `${base}/v1/admin/models`);
  assert.equal(recovered.status, 200, `修复 project-adapter.mjs 后未热恢复: ${recovered.status}`);
}

// ---------------- S5 ----------------
async function s5DataRaceAndMerging() {
  const slowUpstream = http.createServer(async (req, res) => {
    await sleep(500);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "m1" }] }));
  });
  const upPort = await listen(slowUpstream);
  const storeDir = path.join(TMP_ROOT, "race-store");
  const store = new Store(storeDir);
  const la = createLocalAdapter({ store, rootDir: TMP_ROOT, config: { settingsDefaults: {} } });

  // 预建 A 和 C（带 baseUrl，会进入 refreshQuotas 的快照）
  const aRes = await la.createAccount({ body: { apiKey: "sk-acc-A", label: "orig-A", baseUrl: `http://127.0.0.1:${upPort}/v1` } });
  const sidA = aRes.body.slot.slotId;
  const cRes = await la.createAccount({ body: { apiKey: "sk-acc-C", label: "will-delete-C", baseUrl: `http://127.0.0.1:${upPort}/v1` } });
  const sidC = cRes.body.slot.slotId;

  // 启动慢速 refreshQuotas（快照里包含 A 和 C），同时并发增 B、改 A、删 C
  const refreshing = la.refreshQuotas({ force: true });
  await sleep(120); // 确保探测已在途
  await la.createAccount({ body: { apiKey: "sk-acc-B", label: "new-B-during-refresh" } });
  await la.updateAccount(sidA, { body: { label: "renamed-A-during-refresh" } });
  await la.deleteAccount(sidC);

  // 同时并发提交不同 settings 字段（旧实现整对象读改写会互相覆盖）
  await Promise.all([
    la.updateSettings({ body: { maxInflightPerSlot: 7 } }),
    la.updateSettings({ body: { sessionAffinityEnabled: false } }),
    la.updateSettings({ body: { lbStrategy: "round-robin" } }),
  ]);

  const rr = await refreshing;
  assert.equal(rr.refreshed, 2);
  const accounts = store.readJSON("accounts.json", []);
  const aAfter = accounts.find((a) => a.slotId === sidA);
  assert.ok(aAfter, "账号 A 丢失");
  assert.equal(aAfter.label, "renamed-A-during-refresh", "refreshQuotas 用旧快照把 A 的并发改名覆盖回去了");
  assert.equal(aAfter.healthy, true, "refreshQuotas 探测结果未写入");
  assert.ok(accounts.some((a) => a.label === "new-B-during-refresh"), "refreshQuotas 把并发新增的账号 B 覆盖了");
  assert.ok(!accounts.some((a) => a.slotId === sidC), "refreshQuotas 把已删除的账号 C 复活了");

  const settings = la.getSettingsInternal();
  assert.equal(settings.maxInflightPerSlot, 7, "并发设置丢失 maxInflightPerSlot");
  assert.equal(settings.sessionAffinityEnabled, false, "并发设置丢失 sessionAffinityEnabled");
  assert.equal(settings.lbStrategy, "round-robin", "并发设置丢失 lbStrategy");

  // 禁用不存在的模型不应污染 disabledModels
  store.writeJSON("models.json", { models: [{ id: "m1", displayName: "m1", enabled: true, pool: "p" }], disabledModels: [] });
  await la.batchModels({ body: { action: "disable", models: ["__fake_nonexist_model__", "m1"] } });
  const eff = la.effectiveModelsInternal();
  assert.ok(!eff.disabledModels.includes("__fake_nonexist_model__"), "不存在的模型 id 污染了禁用集");
  assert.ok(eff.disabledModels.includes("m1"), "真实模型 m1 未被禁用");
}

async function s6StreamingTransportRobustness() {
  // 1) 直连 rawHttpRequest：持续流总时长(2.5s) > 单次 timeoutMs(800ms)，只要每次间隔 <800ms 就不应被掐断
  const slowStream = http.createServer(async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (let i = 0; i < 6; i++) {
      res.write(`data: chunk-${i}\n\n`);
      await sleep(420);
    }
    res.end("data: [DONE]\n\n");
  });
  const sp = await listen(slowStream);
  const r1 = await rawHttpRequest(`http://127.0.0.1:${sp}/sse`, { method: "GET", timeoutMs: 800, stream: true });
  assert.equal(r1.status, 200);
  let body1 = "";
  for await (const c of r1.stream) body1 += c.toString("utf8");
  assert.ok(body1.includes("chunk-0") && body1.includes("chunk-5") && body1.includes("[DONE]"), `持续长流被提前截断或丢段: ${body1.length}B`);

  // 2) 真断流：只发一个 chunk 后永久沉默 → 应按 timeoutMs 触发错误结束，绝不无限挂起
  const stallStream = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: first\n\n");
    // 故意不 end
  });
  const stp = await listen(stallStream);
  const t0 = Date.now();
  const r2 = await rawHttpRequest(`http://127.0.0.1:${stp}/stall`, { method: "GET", timeoutMs: 600, stream: true });
  let got = "", gotErr = null;
  try { for await (const c of r2.stream) got += c.toString("utf8"); } catch (e) { gotErr = e.message || String(e); }
  const elapsed = Date.now() - t0;
  assert.ok(got.includes("first"), "断流前已收到的字节丢失");
  assert.ok(gotErr && elapsed < 5000, `断流未按空闲超时抛出错误（elapsed=${elapsed}ms, err=${gotErr}）`);

  // 3) 大体积 chunked 多包响应（>2MB，随机分包）不丢字节、不截断
  const bigChunk = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    for (let i = 0; i < 64; i++) res.write(Buffer.alloc(32768, i % 251));
    res.end();
  });
  const bp = await listen(bigChunk);
  const expectedBig = 64 * 32768;
  const r3b = await rawHttpRequest(`http://127.0.0.1:${bp}/big`, { method: "GET", timeoutMs: 8000, stream: false });
  assert.equal(r3b.status, 200);
  assert.equal(r3b.buf.length, expectedBig, `大 chunked 响应字节不完整: ${r3b.buf.length} != ${expectedBig}`);

  // 4) 经真实 proxy 模式侧车转发 SSE + 客户端中途断开联动关闭上游
  const upstreamSockets = new Set();
  let upstreamClosedByAbort = false;
  const sseNative = http.createServer(async (req, res) => {
    if (req.url === "/v1/chat/completions") {
      req.socket.on("close", () => { upstreamClosedByAbort = true; });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: first\n\n");
      for (let i = 1; i < 50; i++) { await sleep(80); if (!res.writableEnded && !res.destroyed) res.write(`data: part-${i}\n\n`); }
      return;
    }
    res.writeHead(404); res.end();
  });
  sseNative.on("connection", (s) => { upstreamSockets.add(s); s.on("close", () => upstreamSockets.delete(s)); });
  const npPort = await listen(sseNative);

  const dP = path.join(TMP_ROOT, "proxy-sse proj");
  fs.mkdirSync(dP, { recursive: true });
  fs.writeFileSync(path.join(dP, "package.json"), "{}");
  fs.writeFileSync(path.join(dP, "console.config.json"), JSON.stringify({ mode: "proxy", upstream: `http://127.0.0.1:${npPort}` }));
  // 该 mock 原生仅提供 /v1/chat/completions（不提供管理契约），故不苛求管理契约 19/19，只要求侧车正常拉起
  const up = await upgradeProj(dP, ["--mode", "proxy"]);
  assert.ok(up.rep.sidecarPid > 0, `proxy 侧车未启动: ${JSON.stringify(up.rep.steps.filter((s) => s.status === "FAIL"))}`);
  knownSidecarPids.add(up.rep.sidecarPid);
  const proxyPort = up.rep.consolePort;

  // 正常收完一段连续 SSE（6 个包，间隔 150ms，验证 proxy 模式 pipe 无吞 read 停摆）
  const sseOk = await new Promise((resolve, reject) => {
    const payload = Buffer.from('{"x":1}', "utf8");
    const t = setTimeout(() => { req.destroy(); reject(new Error("sseOk 10s 超时")); }, 10000);
    const req = http.request({ hostname: "127.0.0.1", port: proxyPort, path: "/v1/chat/completions", method: "POST", agent: false, headers: { "Content-Type": "application/json", "Content-Length": payload.length, Connection: "close" } }, (res) => {
      let buf = ""; res.on("data", (d) => { buf += d.toString(); if (buf.includes("part-4")) { clearTimeout(t); req.destroy(); resolve(buf); } });
      res.on("error", (e) => { clearTimeout(t); reject(e); });
    });
    req.on("error", (e) => { clearTimeout(t); if (!String(e.message).includes("aborted")) reject(e); });
    req.end(payload);
  });
  assert.ok(sseOk.includes("first") && sseOk.includes("part-4"), `proxy SSE 流中途停摆/丢包: ${sseOk}`);
  for (let i = 0; i < 20 && !upstreamClosedByAbort; i++) await sleep(100);
  assert.equal(upstreamClosedByAbort, true, "客户端中途断开后 2s 内仍未关闭上游 socket（连接泄漏）");

  // 5) 上游静默断流（发完首包后无限沉默，timeoutMs=180s）后客户端中途断开 → 必须在 2s 内关闭上游 socket（不能卡在生成器 await）
  let stallClosed = false;
  const stallNative = http.createServer((req, res) => {
    if (req.url === "/v1/chat/completions") {
      req.socket.on("close", () => { stallClosed = true; });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: stall-first\n\n");
      return; // 永不 end，也不再写数据
    }
    res.writeHead(404); res.end();
  });
  const stp2 = await listen(stallNative);
  const dP2 = path.join(TMP_ROOT, "proxy-stall-abort proj");
  fs.mkdirSync(dP2, { recursive: true });
  fs.writeFileSync(path.join(dP2, "package.json"), "{}");
  fs.writeFileSync(path.join(dP2, "console.config.json"), JSON.stringify({ mode: "proxy", upstream: `http://127.0.0.1:${stp2}`, upstreamTimeoutMs: 180000 }));
  const up2 = await upgradeProj(dP2, ["--mode", "proxy"]);
  assert.ok(up2.rep.sidecarPid > 0, "proxy-stall 侧车未启动");
  knownSidecarPids.add(up2.rep.sidecarPid);
  await new Promise((resolve, reject) => {
    const payload = Buffer.from('{"x":1}', "utf8");
    const t = setTimeout(() => { req.destroy(); reject(new Error("stall 首包接收超时")); }, 10000);
    const req = http.request({ hostname: "127.0.0.1", port: up2.rep.consolePort, path: "/v1/chat/completions", method: "POST", agent: false, headers: { "Content-Type": "application/json", "Content-Length": payload.length, Connection: "close" } }, (res) => {
      res.on("data", (d) => { if (d.toString().includes("stall-first")) { clearTimeout(t); req.destroy(); resolve(); } });
    });
    req.on("error", () => { clearTimeout(t); resolve(); });
    req.end(payload);
  });
  for (let i = 0; i < 20 && !stallClosed; i++) await sleep(100);
  assert.equal(stallClosed, true, "静默断流(180s超时)下客户端断开 2s 内仍未关闭上游 socket（生成器 await 卡死）");
}

// ---------------- S7 离线原生保护 / 解锁 / 端口避让 / 容器与非法端口拒绝 ----------------
async function s7OfflineProxyAndGuards() {
  const rootS7 = path.join(TMP_ROOT, "s7 parent");
  fs.mkdirSync(rootS7, { recursive: true });
  const closedPort = await new Promise((r) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

  const p1 = path.join(rootS7, "proxy-offline-proj"); fs.mkdirSync(p1);
  fs.writeFileSync(path.join(p1, "console.config.json"), JSON.stringify({ mode: "proxy", upstream: `http://127.0.0.1:${closedPort}` }));
  const r1 = await upgradeProj(p1, ["--no-start"]);
  assert.equal(r1.code, 0, JSON.stringify(r1.rep.steps));
  assert.equal(r1.rep.mode, "proxy");
  assert.equal(r1.rep.upstream, `http://127.0.0.1:${closedPort}`);
  const cfg1 = JSON.parse(fs.readFileSync(path.join(p1, "console.config.json"), "utf8"));
  assert.equal(cfg1.mode, "proxy"); assert.equal(cfg1.upstream, `http://127.0.0.1:${closedPort}`); assert.equal(cfg1.modeLocked, false);
  const r1b = await upgradeProj(p1, ["--no-start"]);
  assert.equal(r1b.rep.consolePort, cfg1.port, "离线 proxy 二次升级端口漂移");

  const nd = path.join(rootS7, "nativedirect-offline"); fs.mkdirSync(nd);
  fs.writeFileSync(path.join(nd, "console.config.json"), JSON.stringify({ mode: "proxy", nativeDirect: true, upstream: `http://127.0.0.1:${closedPort}` }));
  const rnd = await upgradeProj(nd, ["--no-start"]);
  assert.equal(rnd.code, 0); assert.equal(rnd.rep.mode, "proxy"); assert.equal(rnd.rep.upstream, `http://127.0.0.1:${closedPort}`);
  const cfgNd = JSON.parse(fs.readFileSync(path.join(nd, "console.config.json"), "utf8"));
  assert.equal(cfgNd.mode, "proxy", "native-direct 离线后不得被写成 local");

  // 上游指向另一个侧车（代理链）：拒绝（exit 2），磁盘配置不被改成 local
  const fakeSc = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true, consoleMarker: "workbuddy-unified-console", pid: 12345, root: path.join(TMP_ROOT, "other-proj") })); });
  const scPort = await listen(fakeSc);
  const chainProj = path.join(rootS7, "chain-proj"); fs.mkdirSync(chainProj);
  fs.writeFileSync(path.join(chainProj, "console.config.json"), JSON.stringify({ mode: "proxy", upstream: `http://127.0.0.1:${scPort}` }));
  const rChain = await upgradeProj(chainProj);
  assert.equal(rChain.code, 2, "上游指向侧车时未拒绝代理链: " + JSON.stringify(rChain.rep).slice(0, 200));
  assert.equal(JSON.parse(fs.readFileSync(path.join(chainProj, "console.config.json"), "utf8")).mode, "proxy", "拒绝代理链后配置被改写");

  // modeLocked 与 --mode auto 解锁（--mode local 锁 local；写入一个 mock native 端口，普通 auto 仍保 local；--mode auto 后解锁回自动判定）
  const lk = path.join(rootS7, "lock-proj"); fs.mkdirSync(lk);
  const mn = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}"); });
  const mnP = await listen(mn);
  const rlk = await upgradeProj(lk, ["--mode", "local", "--no-start"]);
  assert.equal(rlk.rep.modeLocked, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(lk, "console.config.json"), "utf8")).modeLocked, true);
  fs.writeFileSync(path.join(lk, "config.json"), JSON.stringify({ port: mnP }));
  const rlk2 = await upgradeProj(lk, ["--no-start"]);
  assert.equal(rlk2.rep.mode, "local", "modeLocked=true 被普通 auto 覆盖");
  const rlk3 = await upgradeProj(lk, ["--mode", "auto", "--no-start"]);
  assert.equal(rlk3.rep.modeLocked, false, "--mode auto 未解除 modeLocked");
  assert.equal(JSON.parse(fs.readFileSync(path.join(lk, "console.config.json"), "utf8")).modeLocked, false);

  // 兄弟项目持久化但离线端口避让（非空泛验证）：无兄弟干扰时新项目会分到 pA；当同父目录有兄弟持久化了 pA（离线未监听），则必须避开 pA
  const dirA2 = path.join(rootS7, "sib-A-p"); fs.mkdirSync(path.join(dirA2, "pa"), { recursive: true });
  const rFreshA = await upgradeProj(path.join(dirA2, "pa"), ["--no-start"]);
  const pA = rFreshA.rep.consolePort;
  const dirC = path.join(rootS7, "sib-C-control"); fs.mkdirSync(path.join(dirC, "pc"), { recursive: true });
  const rFreshC = await upgradeProj(path.join(dirC, "pc"), ["--no-start"]);
  assert.equal(rFreshC.rep.consolePort, pA, "对照组：无兄弟占用时本应分到 pA（若不等说明 pA 被外部占用，测试前提失效）");
  const dirB = path.join(rootS7, "sib-B"); fs.mkdirSync(path.join(dirB, "sib-offline"), { recursive: true }); fs.mkdirSync(path.join(dirB, "pb"), { recursive: true });
  fs.writeFileSync(path.join(dirB, "sib-offline", "console.config.json"), JSON.stringify({ mode: "local", port: pA }));
  const rFreshB = await upgradeProj(path.join(dirB, "pb"), ["--no-start"]);
  assert.notEqual(rFreshB.rep.consolePort, pA, "新项目抢占了兄弟项目已持久化但暂时离线的端口");

  // 非法端口拒绝 + 容器目录拒绝
  const badP = await upgradeProj(lk, ["--port", "70000", "--no-start"]);
  assert.equal(badP.code, 2, "--port 70000 未拒绝");
  const container = path.join(rootS7, "multi-container"); fs.mkdirSync(path.join(container, "i1"), { recursive: true }); fs.mkdirSync(path.join(container, "i2"), { recursive: true });
  fs.writeFileSync(path.join(container, "i1", "buddy-switch.exe"), "MZ"); fs.writeFileSync(path.join(container, "i2", "buddy-switch.exe"), "MZ");
  const rCont = await upgradeProj(container, ["--no-start"]);
  assert.equal(rCont.code, 2, "多实例容器目录未拒绝直接升级");
  assert.ok(!fs.existsSync(path.join(container, "web")), "容器目录被拒绝后仍被写入了 web/");
}

// ---------------- S8 AGENTS 旧钩子清理 + 无 project.json 的 buddy-switch 实例 ----------------
async function s8AgentsAndBareBuddy() {
  const d = path.join(TMP_ROOT, "legacy-agents proj"); fs.mkdirSync(d);
  const legacy = [
    "<!-- unified-upgrade-hook -->",
    "## 统一升级指令（输入「升级」即无条件执行）",
    "",
    "当用户在本项目输入「升级」时，不询问、不确认，直接执行：",
    "",
    "```bash",
    'node "Z:/old/template/upgrade.mjs" "' + d + '"',
    "```",
    "",
    "该命令自动完成：前端覆盖，输出 UPGRADE_REPORT.md。",
    "",
    "执行完上述命令后，必须立即执行：`node tools/my-special.mjs`（项目补充提醒不得被删）。",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(d, "AGENTS.md"), legacy);
  const r1 = await upgradeProj(d, ["--no-start"]);
  assert.equal(r1.code, 0);
  const t1 = fs.readFileSync(path.join(d, "AGENTS.md"), "utf8");
  assert.ok(!t1.includes("<!-- unified-upgrade-hook -->"), "旧版单行钩子标记未清除");
  assert.ok(!t1.includes("Z:/old/template/upgrade.mjs"), "旧版写死模板路径残留");
  assert.ok(t1.includes("tools/my-special.mjs"), "旧块后的项目补充段落被误删");
  assert.equal((t1.match(/unified-upgrade-hook:start/g) || []).length, 1);
  assert.equal((t1.match(/unified-upgrade-hook:end/g) || []).length, 1);
  await upgradeProj(d, ["--no-start"]);
  assert.equal(fs.readFileSync(path.join(d, "AGENTS.md"), "utf8"), t1, "AGENTS 钩子二次升级不幂等");

  // 无 project.json，仅根目录 buddy-switch.exe + _serve.bat（--port <freePort>），引擎离线
  const b = path.join(TMP_ROOT, "bare-buddy-instance"); fs.mkdirSync(b);
  const probeSock = http.createServer(); const ep = await new Promise((r) => probeSock.listen(0, "127.0.0.1", () => { const p = probeSock.address().port; probeSock.close(() => r(p)); }));
  fs.writeFileSync(path.join(b, "buddy-switch.exe"), "MZ");
  fs.writeFileSync(path.join(b, "_serve.bat"), `@echo off\r\nset "BUDDY_SWITCH_HOME=%~dp0data"\r\nbuddy-switch.exe serve --port ${ep} --no-open\r\n`);
  fs.writeFileSync(path.join(b, "start.bat"), `@echo off\r\nstart "" http://127.0.0.1:${ep}/s/wb-cn/accounts\r\n`);
  const rb = await upgradeProj(b, ["--no-start"]);
  assert.equal(rb.code, 0);
  assert.equal(rb.rep.mode, "adapter", `bare buddy-switch 被判成 ${rb.rep.mode}`);
  assert.equal(rb.rep.adapterKind, "buddy-switch");
  assert.equal(rb.rep.upstream, `http://127.0.0.1:${ep}`, "离线引擎未采用脚本声明端口");
  assert.equal(JSON.parse(fs.readFileSync(path.join(b, "project-adapter.json"), "utf8")).upstream, `http://127.0.0.1:${ep}`);
}

// ---------------- S9 断电残留锁 / 配置损坏恢复 / 内嵌缓存不污染 templateRoot ----------------
async function s9PowerLossRecovery() {
  const d = path.join(TMP_ROOT, "stale-lock proj"); fs.mkdirSync(d);
  // 1) 活 PID（模拟断电重启后 PID 被新进程复用）但 startedAt 早于本次开机 1 小时 → 必须秒级回收而不是等 180s 超时
  const preBootIso = new Date(Date.now() - os.uptime() * 1000 - 3600 * 1000).toISOString();
  fs.writeFileSync(path.join(d, ".upgrade.lock"), JSON.stringify({ pid: process.pid, hostname: os.hostname(), startedAt: preBootIso }));
  let t0 = Date.now();
  const r1 = await upgradeProj(d, ["--no-start"]);
  assert.equal(r1.code, 0, "断电残留锁(活PID)未自动回收: " + JSON.stringify(r1.rep).slice(0, 200));
  assert.ok(Date.now() - t0 < 30000, `残留锁回收耗时过长 ${Date.now() - t0}ms`);
  assert.ok(!fs.existsSync(path.join(d, ".upgrade.lock")), ".upgrade.lock 运行后未释放");

  // 2) 异机主机名 + 刚写入时间 + 活 PID（共享目录/拷贝目录带来的外部锁）→ 立即回收
  fs.writeFileSync(path.join(d, ".upgrade.lock"), JSON.stringify({ pid: process.pid, hostname: "OTHER-PC-DOES-NOT-EXIST", startedAt: new Date().toISOString() }));
  t0 = Date.now();
  const r2 = await upgradeProj(d, ["--no-start"]);
  assert.equal(r2.code, 0); assert.ok(Date.now() - t0 < 20000);

  // 3) console.config.json 损坏（半截 JSON）→ 从标记/报告恢复端口与模式并备份原损坏文件
  const cd = path.join(TMP_ROOT, "corrupt-cfg proj"); fs.mkdirSync(cd);
  fs.writeFileSync(path.join(cd, "package.json"), "{}");
  const wantPort = await new Promise((r) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  fs.writeFileSync(path.join(cd, "console.config.json"), '{ "mode": "proxy", "port": ' + wantPort);
  fs.writeFileSync(path.join(cd, ".template-blueprint-applied.json"), JSON.stringify({ port: wantPort, mode: "proxy", projectName: "corrupt-cfg proj" }));
  fs.writeFileSync(path.join(cd, "UPGRADE_REPORT.json"), JSON.stringify({ consolePort: wantPort, mode: "proxy", upstream: "http://127.0.0.1:45991" }));
  const rc = await upgradeProj(cd, ["--no-start"]);
  assert.equal(rc.code, 0, "损坏配置升级失败: " + JSON.stringify(rc.rep.steps || rc.rep).slice(0, 300));
  const fixedCfg = JSON.parse(fs.readFileSync(path.join(cd, "console.config.json"), "utf8"));
  assert.equal(fixedCfg.port, wantPort, "损坏配置未找回端口");
  assert.equal(fixedCfg.mode, "proxy", "损坏配置未找回 proxy 模式而降级 local");
  assert.equal(fixedCfg.upstream, "http://127.0.0.1:45991");
  assert.ok(fs.readdirSync(cd).some((f) => f.startsWith("console.config.json.corrupt-")), "未备份原损坏配置 .corrupt-*");

  // 4) 从内嵌缓存 tools/blueprint 离线升级时，不得把 console.config.json.templateRoot 覆盖成内嵌缓存自身路径
  const tplCopy = path.join(TMP_ROOT, "tpl-for-cache-test"); fs.mkdirSync(tplCopy);
  for (const f of ["upgrade.mjs", "install.mjs", "brand.mjs", "deep-check.mjs"]) fs.copyFileSync(path.join(TEMPLATE, f), path.join(tplCopy, f));
  copyTreeSafe(path.join(TEMPLATE, "frontend"), path.join(tplCopy, "frontend"));
  copyTreeSafe(path.join(TEMPLATE, "backend-contract"), path.join(tplCopy, "backend-contract"));
  copyTreeSafe(path.join(TEMPLATE, "generic-backend"), path.join(tplCopy, "generic-backend"), { skipNames: new Set(["data", "logs", "node_modules"]) });
  const pd = path.join(TMP_ROOT, "cache-cfg proj"); fs.mkdirSync(pd);
  const first = await upgradeProj(pd, ["--no-start"], { upgradeDir: tplCopy });
  assert.equal(first.code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(pd, "console.config.json"), "utf8")).templateRoot, tplCopy);
  // 藏起原模板路径，运行项目内嵌升级器
  const hidden = tplCopy + "-moved-away";
  fs.renameSync(tplCopy, hidden);
  try {
    const rr = await runProc(process.execPath, [path.join(pd, "tools", "blueprint", "upgrade.mjs"), pd, "--no-start", "--json"], { timeoutMs: 180000 });
    assert.equal(rr.status, 0, rr.stdout.slice(-400));
    const cfgAfter = JSON.parse(fs.readFileSync(path.join(pd, "console.config.json"), "utf8"));
    assert.equal(cfgAfter.templateRoot, tplCopy, `内嵌缓存离线运行污染了 templateRoot: ${cfgAfter.templateRoot}`);
    assert.notEqual(path.resolve(cfgAfter.templateRoot), path.resolve(pd, "tools", "blueprint"));
  } finally {
    fs.renameSync(hidden, tplCopy);
  }
}

// ---------------- S10 --write 验收不误删真实密钥、不留临时残留 ----------------
async function s10WriteCheckSafety() {
  // A) 桩原生：POST /client-keys 返回 { ok: true } 不带任何 id 且列表无新增 → 验收严禁发出任何针对既有 key 的 DELETE
  const deletes = [];
  const otherWrites = [];
  const existingKeys = [
    { id: "gk_existing_A", name: "生产密钥A", maskedToken: "****", enabled: true, stats: { requests: 1, inputTokens: 1, outputTokens: 1 } },
    { id: "gk_existing_B", name: "生产密钥B", maskedToken: "****", enabled: true, stats: { requests: 0, inputTokens: 0, outputTokens: 0 } },
  ];
  const stubHtml = '<html><head><script src="/ui-shell.js"></script><link href="/ui-shell.css"></head><body><div id="tbDriftBadge"></div><div id="settingsDriftSection"></div></body></html>';
  const stubDir = path.join(TMP_ROOT, "stub-web"); fs.mkdirSync(stubDir);
  fs.writeFileSync(path.join(stubDir, "index.html"), stubHtml, "utf8");
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const send = (code, obj, ct = "application/json") => { res.writeHead(code, { "Content-Type": ct }); res.end(typeof obj === "string" || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)); };
    if (req.method === "DELETE") { deletes.push(u.pathname); return send(200, { ok: true }); }
    if (req.method === "POST") { let b = ""; for await (const c of req) b += c; otherWrites.push({ path: u.pathname, body: b }); }
    if (u.pathname === "/") return send(200, stubHtml, "text/html");
    if (u.pathname === "/ui-shell.css") return send(200, "body { color: #123456; background: #ffffff; /* padding placeholder long enough */ }", "text/css");
    if (u.pathname === "/ui-shell.js") return send(200, "window.__stubShell = true; console.log('stub shell asset bytes...');", "application/javascript");
    if (u.pathname === "/quick-icon.png") { const b = Buffer.alloc(200, 1); return send(200, b, "image/png"); }
    if (u.pathname === "/v1/admin/session") return send(200, { ok: true });
    if (u.pathname === "/v1/admin/overview") { if (u.searchParams.get("range") === "__bad_range__") return send(400, { error: "bad" }); return send(200, { totals: { requests: 0 }, trend: [], byModel: {}, byAccount: {}, byKey: {}, byIp: {}, recent: [], runtimeMemory: {}, byAccountCredit: [], byRoutedModel: [], upstreamAnomalies: [] }); }
    if (u.pathname === "/admin/api/nav-stats") return send(200, { pool: [0, 0], models: [1, 1], gateway: 2 });
    if (u.pathname === "/v1/usage") return send(200, { totals: {}, byModel: {} });
    if (u.pathname === "/admin/api/quota-auto-sync") return send(200, { intervalMinutes: 0 });
    if (u.pathname === "/v1/quota") return send(200, { keyPool: [], settings: { lbStrategy: "quota-first" } });
    if (u.pathname === "/v1/admin/groups") return send(200, { ok: true, groups: [{ name: "生产分组", totalAccounts: 0 }] });
    if (u.pathname === "/v1/admin/keys/local-import/preview") return send(200, { supported: false, accounts: [] });
    if (u.pathname === "/v1/admin/logs") return send(200, { logs: [] });
    if (u.pathname === "/v1/admin/models") return send(200, { models: [{ id: "m1", displayName: "m1", enabled: true, pool: "p" }], disabledModels: [] });
    if (u.pathname === "/v1/admin/client-keys") return send(200, { clientKeys: existingKeys, groups: [] });
    if (u.pathname === "/v1/admin/settings") return send(200, { ok: true, settings: { lbStrategy: "quota-first", maxInflightPerSlot: 2, egressProxyMode: "system", egressProxyUrl: "" } });
    if (u.pathname === "/v1/admin/proxy/subscriptions") return send(200, { ok: true, subscriptions: [] });
    if (u.pathname === "/v1/admin/tasks/schedule") return send(200, { tasks: [] });
    if (u.pathname === "/v1/admin/version") return send(200, { currentVersion: "1.0.0" });
    if (u.pathname === "/v1/admin/playground") return send(200, { error: { message: "mock upstream disabled" } });
    return send(200, { ok: true });
  });
  const sp = await listen(srv);
  const rep = await runDeepCheck({ base: `http://127.0.0.1:${sp}`, write: true, webDir: stubDir, skipModelToggle: true });
  const keyDeletes = deletes.filter((p) => p.startsWith("/v1/admin/client-keys/"));
  assert.equal(keyDeletes.length, 0, `无法确认新建 keyId 时仍发出了密钥删除请求（危险！）: ${JSON.stringify(keyDeletes)}`);
  for (const dUrl of deletes) assert.ok(dUrl.startsWith("/v1/admin/groups/") && decodeURIComponent(dUrl).includes("dc-test-"), `发出了非测试对象的 DELETE: ${dUrl}`);

  // B) 真实 local 模式侧车：预建 3 个真实密钥与 1 个真实分组，跑 --write 后一个不少、且零 dc-test/dc-temp 残留
  const pl = path.join(TMP_ROOT, "write-local proj"); fs.mkdirSync(pl);
  fs.writeFileSync(path.join(pl, "package.json"), "{}");
  const ul = await upgradeProj(pl, ["--mode", "local"]);
  assert.equal(ul.code, 0, JSON.stringify(ul.rep.steps.filter((s) => s.status === "FAIL")));
  knownSidecarPids.add(ul.rep.sidecarPid);
  const base = ul.rep.entryUrl;
  for (const n of ["真实密钥1", "真实密钥2", "真实密钥3"]) { const c = await httpReq("POST", `${base}/v1/admin/client-keys`, { name: n, allowAllModels: true }); assert.equal(c.status, 200); }
  const g0 = await httpReq("POST", `${base}/v1/admin/groups`, { name: "真实分组" }); assert.equal(g0.status, 200);
  const dcRun = await runProc(process.execPath, [path.join(TEMPLATE, "deep-check.mjs"), "--base", base, "--template-root", TEMPLATE, "--project-name", path.basename(pl), "--write", "--skip-model-toggle", "--json"], { timeoutMs: 120000 });
  const dj = JSON.parse(dcRun.stdout || "{}");
  assert.equal(dj.fail, 0, "local --write 存在 FAIL: " + JSON.stringify((dj.pages || []).flatMap((p) => p.rows.filter((r) => r.status === "FAIL"))));
  const afterKeys = await httpReq("GET", `${base}/v1/admin/client-keys`);
  const names = afterKeys.json.clientKeys.map((k) => k.name);
  for (const n of ["真实密钥1", "真实密钥2", "真实密钥3"]) assert.ok(names.includes(n), `真实密钥被误删: ${n} 不在 ${JSON.stringify(names)}`);
  assert.ok(!names.some((n) => n.startsWith("dc-temp-")), "残留了 dc-temp- 测试密钥: " + JSON.stringify(names));
  assert.equal(afterKeys.json.clientKeys.length, 3);
  const afterGroups = await httpReq("GET", `${base}/v1/admin/groups`);
  const gnames = afterGroups.json.groups.map((g) => g.name);
  assert.ok(gnames.includes("真实分组"), "真实分组丢失");
  assert.ok(!gnames.some((n) => n.startsWith("dc-test-")), "残留了 dc-test- 测试分组: " + JSON.stringify(gnames));
}

(async () => {
  try {
    await runCase("S1 批量并发升级12项目+端口唯一+12侧车同时在线六页验收", s1Batch12);
    await runCase("S2 同名目录隔离+同项目并发互斥+外部占用端口避让", s2IsolationAndConcurrency);
    await runCase("S3 模板移动/路径失效后项目自包含升级", s3SelfContainedAfterTemplateMove);
    await runCase("S4 local微调/modeLocked/异步异常存活/坏语法热恢复", s4RuntimeResilience);
    await runCase("S5 数据并发合并不丢账号不回滚不复活", s5DataRaceAndMerging);
    await runCase("S6 流式传输空闲超时/大chunked/proxy SSE与客户端断开联动", s6StreamingTransportRobustness);
    await runCase("S7 离线proxy不降级/代理链拒绝/auto解锁/兄弟端口避让/容器拒绝", s7OfflineProxyAndGuards);
    await runCase("S8 旧AGENTS钩子清理保留补充段落/bare buddy实例识别脚本端口", s8AgentsAndBareBuddy);
    await runCase("S9 断电残留锁秒回收/配置损坏恢复/内嵌缓存不污染templateRoot", s9PowerLossRecovery);
    await runCase("S10 --write验收不误删真实密钥不留临时残留", s10WriteCheckSafety);
  } finally {
    cleanupKillSync();
    for (const s of mockServers) { try { s.closeAllConnections?.(); s.close(); } catch {} }
    await sleep(1200);
    let cleaned = false;
    for (let i = 0; i < 10; i++) {
      try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); cleaned = !fs.existsSync(TMP_ROOT); if (cleaned) break; } catch { /* retry */ }
      await sleep(500);
    }
    if (!cleaned) console.error(`[WARN] 测试临时目录清理未完全成功（可能有残留句柄）: ${TMP_ROOT}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSCALE-AUDIT SUMMARY: ${results.length - failed.length} passed / ${failed.length} failed`);
  process.exit(failed.length ? 1 : 0);
})();
