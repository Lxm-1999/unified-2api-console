#!/usr/bin/env node
// WorkBuddy 实装蓝本 · 通用统一后端（v2 重构版）
// 三种运行模式（在 console.config.json 指定 mode，或由 upgrade.mjs 自动判定写入）：
//   mode: "proxy"   原生契约后端桥：本地托管统一前端 web/，所有 API 原样流式转发给真实原生后端（自动修正常见形状字段、Origin/CSRF/Cookie），不建本地影子数据。
//   mode: "adapter" 项目适配桥：内置 buddy-switch / magpie / cockpit 桥接器 + 项目根 project-adapter.mjs 自定义微调（热加载）。
//   mode: "local"   本地真实网关后端：accounts.json / client-keys.json / settings.json 等是唯一数据源，并内置真实 OpenAI/Anthropic 转发网关（密钥鉴权、模型启停、并发、代理、日志全部真实生效）。
// 运行：node generic-backend/server.mjs --root <项目根> [--port <端口>] [--host 127.0.0.1]
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Store } from "./lib/store.mjs";
import { sendJSON, sendError, readBody, readRawBody } from "./lib/util.mjs";
import { rawHttpRequest } from "./lib/http-proxy.mjs";
import { normalizeModel, normalizeAccount, normalizeLog, publicAccount, publicLog, keyPoolView } from "./lib/normalize.mjs";
import { normalizeOverviewShape } from "./lib/aggregate.mjs";
import { isAdminHostAllowed, checkOriginAndCsrf, AdminPasswordAuth, renderLoginPage } from "./lib/security.mjs";
import { createLocalAdapter } from "./lib/local-adapter.mjs";
import { createLocalGateway } from "./lib/local-gateway.mjs";
import { createBuiltinByKind, loadAdapterWithCustom } from "./lib/adapters/index.mjs";
import { createUnifiedDispatcher } from "./lib/dispatch.mjs";
import { unwrap as unwrapCustom } from "./lib/pages/context.mjs";
import { createClientContractService } from "./lib/client-contract.mjs";

const __filename = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(__filename);

function arg(name, fallback) {
  const idx = process.argv.indexOf("--" + name);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const eq = process.argv.find((a) => a.startsWith("--" + name + "="));
  return eq ? eq.slice(name.length + 3) : fallback;
}

function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}

const root = path.resolve(arg("root", path.resolve(scriptDir, "..")));
const cfgPath = path.join(root, "console.config.json");
const fileCfg = readJson(cfgPath, {}) || {};
const port = Number(arg("port", process.env.PORT || fileCfg.port || 41790));
const host = String(arg("host", fileCfg.host || "127.0.0.1"));
const store = new Store(path.resolve(root, fileCfg.dataDir || "data/console"));
const config = {
  host, port,
  name: String(fileCfg.name || path.basename(root)),
  version: String(fileCfg.consoleVersion || "2.4.0"),
  webDir: path.resolve(root, fileCfg.webDir || "web"),
  dataDir: store.dir,
  settingsDefaults: fileCfg.settingsDefaults || {},
};

const projectAdapterPath = path.join(root, "project-adapter.json");
let paCache = { mtime: -1, val: {} };
function getProjectProfile() {
  try {
    const m = fs.statSync(projectAdapterPath).mtimeMs;
    if (m !== paCache.mtime) paCache = { mtime: m, val: readJson(projectAdapterPath, {}) || {} };
  } catch { paCache = { mtime: -1, val: {} }; }
  return paCache.val;
}

function resolveMode() {
  if (["proxy", "adapter", "local"].includes(String(fileCfg.mode || ""))) return String(fileCfg.mode);
  if (getProjectProfile().kind && String(fileCfg.mode || "") !== "local") return "adapter";
  const adJson = readJson(path.join(root, "adapter.json"), {}) || {};
  if (adJson.baseUrl && fileCfg.nativeProxy === true) return "proxy";
  return "local";
}
const mode = resolveMode();
const nativeUpstream = String(
  fileCfg.upstream || getProjectProfile().upstream || readJson(path.join(root, "adapter.json"), {})?.baseUrl || process.env.NATIVE_UPSTREAM || ""
).replace(/\/+$/, "");

// 客户端契约服务：三模式统一提供 GET /api/client-drift、POST /api/client-drift/recheck、POST /api/client-drift/rebaseline
// （与 目标网关项目 Go gw/internal/drift 同构：本地 app.asar 语义指纹 + 官网最新版核对 + 基线备份/更新）
const clientContract = createClientContractService({ rootDir: root, store, config, profile: getProjectProfile(), templateRoot: scriptDir });
const localAdapter = createLocalAdapter({ rootDir: root, store, config });
const localGateway = createLocalGateway({ store, localAdapter, clientContract: clientContract.gatewayHook() });
// 本地模式在线测试走真实本地网关全链路
localAdapter.playground = async ({ body }) => localGateway.playground({ model: body?.model, prompt: body?.prompt });
if (mode === "local") localAdapter.startTaskScheduler();

let baseAdapter = localAdapter;
if (mode === "adapter") {
  const kind = getProjectProfile().kind || "local";
  baseAdapter = createBuiltinByKind(kind, { rootDir: root, store, config, localAdapter }, getProjectProfile());
}

// project-adapter.mjs 在 local / adapter / proxy（代理模式下仅 handleCustom 管理接口）下均生效；文件不存在时零开销直通 baseAdapter
let customCache = { mtime: -1, adapter: baseAdapter };
let customLoading = null;
function getCurrentAdapter() {
  return customCache.adapter;
}
async function ensureCustomAdapter() {
  const p = path.join(root, "project-adapter.mjs");
  let mtime = -1;
  try { mtime = fs.statSync(p).mtimeMs; } catch { mtime = -1; }
  if (customCache.mtime === mtime) return customCache.adapter;
  if (!customLoading) {
    customLoading = loadAdapterWithCustom({ rootDir: root, store, config, profile: getProjectProfile(), baseAdapter })
      .then((ad) => { customCache = { mtime, adapter: ad }; return ad; })
      .catch((e) => { console.error("[generic-backend] 自定义适配器加载异常:", e); return baseAdapter; })
      .finally(() => { customLoading = null; });
  }
  await customLoading;
  return customCache.adapter;
}

const dispatcher = createUnifiedDispatcher({
  rootDir: root, config, store,
  getAdapter: () => getCurrentAdapter(),
  localGateway: mode === "local" ? localGateway : null,
});

// 守护进程兜底：后台定时器/异步任务中的未捕获 Promise 拒绝绝不能把长跑的侧车进程杀死
process.on("unhandledRejection", (err) => {
  console.error("[generic-backend] 捕获未处理的 Promise 拒绝（进程保持运行）:", err?.stack || err);
});
process.on("uncaughtException", (err) => {
  console.error("[generic-backend] 捕获未同步异常（进程保持运行）:", err?.stack || err);
});

const passwordAuth = new AdminPasswordAuth(store.dir, fileCfg.passwordAuth === true);
const serverStartedAt = Date.now();

// ---------- 工具 ----------
function serveStaticFile(res, name) {
  const safe = name === "index.html" ? "index.html" : path.basename(name);
  const p = path.join(config.webDir, safe);
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return false;
  const data = fs.readFileSync(p);
  const ext = path.extname(safe).toLowerCase();
  const mime = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".png": "image/png", ".ico": "image/png" }[ext] || "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": mime, "Content-Length": data.length,
    "Cache-Control": safe === "index.html" ? "no-cache" : "public, max-age=300",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(data);
  return true;
}

function cleanUpstreamResponseHeaders(h, { forStream = false } = {}) {
  const out = {};
  const drop = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "host", "access-control-allow-origin"]);
  for (const [k, v] of Object.entries(h || {})) {
    if (drop.has(k.toLowerCase())) continue;
    if (k.toLowerCase() === "set-cookie") {
      const arr = Array.isArray(v) ? v : [v];
      out["Set-Cookie"] = arr.map((s) => String(s).replace(/;\s*Domain=[^;]+/gi, "").replace(/;\s*Secure/gi, "").replace(/;\s*Path=[^;]+/gi, "") + "; Path=/; SameSite=Lax");
      continue;
    }
    if (k.toLowerCase() === "location") {
      out[k] = String(v).replace(new RegExp("^" + nativeUpstream.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "") || "/";
      continue;
    }
    if (forStream || k.toLowerCase() !== "content-length") out[k] = v;
  }
  return out;
}

async function proxyToNative(req, res, { method, pathWithQuery, rawBody }) {
  const targetUrl = nativeUpstream + pathWithQuery;
  const inH = req.headers || {};
  const headers = {};
  for (const k of ["authorization", "x-api-key", "cookie", "content-type", "accept", "anthropic-version", "anthropic-beta", "x-conversation-id", "user-agent", "openai-beta", "x-console-lang"]) {
    if (inH[k] !== undefined) headers[k] = inH[k];
  }
  headers["X-Console-CSRF"] = String(inH["x-console-csrf"] || "1");
  if (inH.origin || method !== "GET") headers["Origin"] = nativeUpstream;
  headers["Referer"] = nativeUpstream + (inH.referer ? "/" : "/");
  if (inH["sec-fetch-site"]) headers["Sec-Fetch-Site"] = "same-origin";

  let r;
  try {
    r = await rawHttpRequest(targetUrl, { method, headers, body: rawBody && rawBody.length ? rawBody : undefined, timeoutMs: Number(fileCfg.upstreamTimeoutMs || 180000), stream: true });
  } catch (e) {
    return sendError(res, 502, "native_upstream_unreachable", `原生后端不可达（${nativeUpstream}）：${e.message || e}`);
  }

  // 客户端断开（不论请求体是否早已读完，必须看响应侧 res 的 close）或响应流出错时，立即取消并关闭上游连接
  const cancelUpstream = () => { try { r.destroyUpstream ? r.destroyUpstream() : r.stream.destroy(); } catch { /* ignore */ } };
  res.on("close", cancelUpstream);
  res.on("error", cancelUpstream);
  if (res.destroyed) { cancelUpstream(); return; }

  // 非流式/需要形状补齐的只读 GET：缓冲并归一化
  const p = pathWithQuery.split("?")[0];
  const normRoutes = method === "GET" && ["/v1/admin/overview", "/v1/admin/models", "/v1/quota", "/v1/admin/logs", "/v1/usage", "/admin/api/nav-stats", "/admin/api/quota-auto-sync", "/v1/admin/groups", "/v1/admin/prompts", "/v1/admin/version", "/v1/admin/settings"].includes(p) || (method === "GET" && /^\/v1\/admin\/logs\/[^/]+$/.test(p));
  if (normRoutes) {
    const chunks = [];
    let total = 0;
    try {
      for await (const c of r.stream) {
        total += c.length;
        if (total <= 16 * 1024 * 1024) chunks.push(c);
        if (total > 64 * 1024 * 1024) { cancelUpstream(); return sendError(res, 502, "upstream_response_too_large", "原生响应超过 64MB 上限"); }
      }
    } catch (e) {
      cancelUpstream();
      if (res.destroyed) return;
      throw e;
    }
    const buf = Buffer.concat(chunks);
    const ct = String(r.headers["content-type"] || "");
    const outHeaders = cleanUpstreamResponseHeaders(r.headers);

    // 原生缺失个别只读端点（404/非 JSON）时，用原生其他真实只读接口即时派生补齐（不建本地影子状态）
    const needSynthesize = (r.status === 404 || r.status === 405 || !ct.includes("json")) && [
      "/admin/api/nav-stats", "/admin/api/quota-auto-sync", "/v1/admin/groups", "/v1/admin/prompts", "/v1/admin/version",
    ].includes(p);
    if (needSynthesize) {
      const fetchNativeJson = async (np) => {
        try {
          const nr = await rawHttpRequest(nativeUpstream + np, { method: "GET", headers: { Accept: "application/json", Cookie: String(inH.cookie || "") }, timeoutMs: 15000, stream: false });
          if (nr.status === 200 && String(nr.headers["content-type"] || "").includes("json")) return JSON.parse(nr.buf.toString("utf8"));
        } catch { /* ignore */ }
        return null;
      };
      const [quotaJ, modelsJ, keysJ, logsJ] = await Promise.all([
        fetchNativeJson("/v1/quota"), fetchNativeJson("/v1/admin/models"), fetchNativeJson("/v1/admin/client-keys"), fetchNativeJson("/v1/admin/logs"),
      ]);
      const kp = Array.isArray(quotaJ?.keyPool) ? quotaJ.keyPool : (Array.isArray(quotaJ?.accounts) ? quotaJ.accounts : []);
      const modList = Array.isArray(modelsJ?.models) ? modelsJ.models : [];
      const keyList = Array.isArray(keysJ?.clientKeys) ? keysJ.clientKeys : [];
      const logList = Array.isArray(logsJ?.logs) ? logsJ.logs : [];
      let synth = null;
      if (p === "/admin/api/nav-stats") {
        synth = { pool: [kp.filter((a) => a.enabled !== false).length, kp.length], logs: Math.min(logList.length, 200), models: [modList.filter((m) => m.enabled !== false).length, modList.length], gateway: keyList.length, version: config.version, runtime: { status: "运行中", uptimeSec: 0, cpuPct: 0, memPct: 0, tip: "proxy-derived" } };
      } else if (p === "/admin/api/quota-auto-sync") {
        synth = { ok: true, intervalMinutes: 0, running: false, lastRunAt: null, completedAt: null, total: kp.length, done: 0 };
      } else if (p === "/v1/admin/groups") {
        const groups = Array.isArray(quotaJ?.groups) && quotaJ.groups.length ? quotaJ.groups : [...new Set(kp.map((a) => a.group || a.accountGroup).filter(Boolean))].map((g) => ({ name: String(g), defined: true, totalAccounts: kp.filter((a) => (a.group || a.accountGroup) === g).length, enabledAccounts: kp.filter((a) => (a.group || a.accountGroup) === g && a.enabled !== false).length, healthyAccounts: kp.filter((a) => (a.group || a.accountGroup) === g && a.healthy !== false).length, boundKeys: keyList.filter((k) => k.accountGroup === g).length }));
        synth = { ok: true, groups };
      } else if (p === "/v1/admin/prompts") {
        synth = { ok: true, totalCount: 0, items: [] };
      } else if (p === "/v1/admin/version") {
        synth = { ok: true, currentVersion: config.version, latestVersion: config.version, hasUpdate: false, selfUpdate: { enabled: false, canApply: false, canRollback: false, builtinVersion: config.version, currentVersion: config.version, reason: "原生后端未提供在线自更新端点" } };
      }
      if (synth) {
        const sb = Buffer.from(JSON.stringify(synth), "utf8");
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": sb.length, "Cache-Control": "no-store" });
        res.end(sb);
        return;
      }
    }

    if (r.status >= 200 && r.status < 300 && ct.includes("json")) {
      try {
        const j = JSON.parse(buf.toString("utf8"));
        let out = j;
        if (p === "/v1/admin/overview") out = normalizeOverviewShape(j);
        else if (p === "/v1/admin/models") {
          const list = Array.isArray(j.models) ? j.models : (Array.isArray(j.data) ? j.data : []);
          out = { ...j, models: list.map(normalizeModel), disabledModels: Array.isArray(j.disabledModels) ? j.disabledModels : list.map(normalizeModel).filter((m) => !m.enabled).map((m) => m.id) };
        } else if (p === "/admin/api/quota-auto-sync" && !("ok" in j)) {
          out = { ...j, ok: true };
        } else if (p === "/v1/admin/groups" && Array.isArray(j.groups)) {
          out = { ok: true, ...j, groups: j.groups.map((g) => ({ defined: true, totalAccounts: 0, enabledAccounts: 0, healthyAccounts: 0, boundKeys: 0, ...g, name: String(g.name || "") })) };
        } else if (p === "/v1/quota") {
          const kp = keyPoolView((j.keyPool || j.accounts || []).map(normalizeAccount));
          const accs = Array.isArray(j.accounts) ? j.accounts.map(normalizeAccount).map(publicAccount) : kp.filter((a) => a.enabled);
          out = { ...j, accounts: accs, keyPool: kp, settings: { lbStrategy: ["quota-aware", "quota-first", "least-busy", "round-robin"].includes(j.settings?.lbStrategy) ? j.settings.lbStrategy : "quota-first" }, groups: Array.isArray(j.groups) ? j.groups : [], runtime: j.runtime || { standbyWs: 0 } };
        } else if (p === "/v1/admin/logs") {
          const raw = Array.isArray(j.logs) ? j.logs : [];
          const hasRange = Boolean(url.searchParams.get("range") || url.searchParams.get("status"));
          const mapped = raw.map((l) => publicLog(normalizeLog(l))).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
          out = { ...j, logs: hasRange ? mapped.slice(0, 1000) : mapped.slice(0, 200) };
        } else if (/^\/v1\/admin\/logs\/[^/]+$/.test(p)) {
          const n = publicLog(normalizeLog(j));
          if (!Array.isArray(n.attempts)) delete n.attempts;
          out = { ...n, imageCount: n.imageCount ?? null, toolNames: n.toolNames ?? null, messageCount: Number(n.messageCount || 0), fingerprint: n.fingerprint || {} };
        } else if (p === "/v1/usage") {
          if (j.settings && !["quota-aware", "quota-first", "least-busy", "round-robin"].includes(j.settings.lbStrategy)) out = { ...j, settings: { ...j.settings, lbStrategy: "quota-first" } };
        } else if (p === "/v1/admin/settings" && j.settings) {
          const s = j.settings;
          out = { ...j, settings: { ...s, lbStrategy: ["quota-aware", "quota-first", "least-busy", "round-robin"].includes(s.lbStrategy) ? s.lbStrategy : "quota-aware" } };
        }
        const nb = Buffer.from(JSON.stringify(out), "utf8");
        outHeaders["Content-Type"] = "application/json; charset=utf-8";
        outHeaders["Content-Length"] = nb.length;
        outHeaders["Cache-Control"] = "no-store";
        res.writeHead(r.status, outHeaders);
        res.end(nb);
        return;
      } catch { /* fallthrough raw send */ }
    }
    outHeaders["Content-Length"] = buf.length;
    res.writeHead(r.status, outHeaders);
    res.end(buf);
    return;
  }

  // 流式原样透传（SSE / 普通 JSON / 二进制 / 文件下载）
  const outHeaders = cleanUpstreamResponseHeaders(r.headers, { forStream: true });
  r.stream.on("error", (e) => { try { res.destroy(e); } catch { /* ignore */ } });
  res.writeHead(r.status, outHeaders);
  r.stream.pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1:" + port}`);
    const p = url.pathname;
    const m = String(req.method || "GET").toUpperCase();

    // 1) Host 防 DNS 重绑定
    if (!isAdminHostAllowed(req.headers.host)) return sendError(res, 403, "host_not_allowed", "控制台仅允许通过本机回环地址访问");

    // CORS 预检：只允许本机 Origin
    if (m === "OPTIONS") {
      const o = String(req.headers.origin || "");
      if (o && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(o)) return sendError(res, 403, "origin_forbidden", "跨站预检拒绝");
      res.writeHead(204, {
        ...(o ? { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Credentials": "true" } : {}),
        "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,PUT,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type,X-Console-CSRF,X-Console-Lang,Authorization",
        "Access-Control-Max-Age": "600",
      });
      return res.end();
    }

    // 健康检查与身份标识（用于进程归属核对，绝不上游转发）
    if (p === "/health" && m === "GET") {
      return sendJSON(res, 200, {
        ok: true, consoleMarker: "workbuddy-unified-console", pid: process.pid, name: config.name, version: config.version,
        mode, root, port, upstream: mode === "proxy" ? nativeUpstream : (getProjectProfile().upstream || null),
        uptimeSeconds: Math.round((Date.now() - serverStartedAt) / 1000),
      });
    }

    // 登录/会话相关路由（在 CSRF 之后、通用鉴权之前）
    const isAuthRoute = p === "/login" || p === "/v1/admin/login" || p === "/admin/api/auth/login" || p === "/v1/admin/logout" || p === "/admin/api/auth/logout" || p === "/v1/admin/setup" || p === "/v1/admin/password" || p === "/admin/api/auth/password" || p === "/v1/admin/session" || p === "/v1/admin/setup-status" || p === "/admin/api/auth/check";

    // 2) CSRF/Origin/跨站校验：写操作全部校验；管理 API 的 GET 也拦截 Sec-Fetch-Site: cross-site
    const isAdminApiPath = p.startsWith("/v1/admin/") || p.startsWith("/admin/api/") || p.startsWith("/api/");
    if (isAdminApiPath || (m !== "GET" && m !== "HEAD")) {
      const sec = checkOriginAndCsrf(req);
      if (!sec.ok) return sendError(res, sec.status || 403, sec.type || "csrf_forbidden", sec.message || "跨站请求被拒绝");
    }

    // 3) 会话密码门禁（仅当 config.passwordAuth=true 且设置了密码）
    const needAuth = passwordAuth.isPasswordConfigured() && !passwordAuth.hasValidSession(req);
    if (m === "GET" && p === "/login") {
      if (passwordAuth.isPasswordConfigured()) {
        if (passwordAuth.hasValidSession(req)) { res.writeHead(302, { Location: "/", "Cache-Control": "no-store" }); return res.end(); }
        const html = Buffer.from(renderLoginPage(config.name), "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": html.length, "Cache-Control": "no-store" });
        return res.end(html);
      }
      res.writeHead(302, { Location: "/", "Cache-Control": "no-store" });
      return res.end();
    }
    if (m === "GET" && needAuth && (p === "/" || p === "/index.html" || ["/overview", "/pool", "/logs", "/models", "/gateway", "/settings"].includes(p))) {
      res.writeHead(302, { Location: "/login", "Cache-Control": "no-store" });
      return res.end();
    }
    if (isAuthRoute && (p === "/v1/admin/login" || p === "/admin/api/auth/login") && m === "POST") {
      const b = await readBody(req);
      if (!passwordAuth.isPasswordConfigured()) {
        passwordAuth.issueSession(res);
        return;
      }
      if (passwordAuth.verifyPassword(b?.password)) passwordAuth.issueSession(res);
      else return sendError(res, 401, "invalid_password", "管理员密码错误");
      return;
    }
    if (isAuthRoute && (p === "/v1/admin/logout" || p === "/admin/api/auth/logout") && m === "POST") {
      return passwordAuth.clearSession(res);
    }
    if (isAuthRoute && p === "/v1/admin/setup" && m === "POST") {
      const b = await readBody(req);
      if (!passwordAuth.needsSetup()) return sendError(res, 400, "already_configured", "已初始化管理员密码");
      if (!b?.password || String(b.password).length < 8) return sendError(res, 400, "weak_password", "密码至少 8 位");
      passwordAuth.setPassword(String(b.password));
      return passwordAuth.issueSession(res);
    }
    if (isAuthRoute && (p === "/v1/admin/password" || p === "/admin/api/auth/password") && m === "POST") {
      if (!passwordAuth.enabled || !passwordAuth.isPasswordConfigured()) {
        return sendError(res, 400, "password_auth_disabled", "当前控制台为免登录模式，未启用管理员密码（如需密码保护请在 console.config.json 设 passwordAuth:true 后升级重启）");
      }
      const b = await readBody(req);
      if (!passwordAuth.hasValidSession(req) && !passwordAuth.verifyPassword(b?.oldPassword)) return sendError(res, 401, "wrong_password", "旧密码不正确");
      if (!b?.newPassword || String(b.newPassword).length < 8) return sendError(res, 400, "weak_password", "新密码至少 8 位");
      passwordAuth.setPassword(String(b.newPassword));
      return passwordAuth.issueSession(res);
    }
    if (isAuthRoute && p === "/v1/admin/session" && m === "GET") {
      if (needAuth) return sendError(res, 401, "admin_auth_required", "需要管理员登录");
      return sendJSON(res, 200, { ok: true });
    }
    if (isAuthRoute && p === "/v1/admin/setup-status" && m === "GET") {
      return sendJSON(res, 200, { ok: true, needsSetup: passwordAuth.needsSetup() });
    }
    if (isAuthRoute && p === "/admin/api/auth/check" && m === "GET") {
      return sendJSON(res, 200, { ok: !needAuth, authenticated: !needAuth, authed: !needAuth, configured: passwordAuth.isPasswordConfigured(), setup_required: passwordAuth.needsSetup() });
    }

    if (needAuth) {
      if (p.startsWith("/v1/") || p.startsWith("/admin/") || p.startsWith("/api/")) return sendError(res, 401, "admin_auth_required", "需要管理员登录");
    }

    // 静态页面与统一前端资产（本地 web/ 前置覆盖后，原生磁盘直读项目也能即时生效）
    if (m === "GET") {
      if (p === "/" || p === "/index.html" || p === "/dashboard" || ["/overview", "/pool", "/logs", "/models", "/gateway", "/settings", "/credentials", "/clientkeys"].includes(p)) {
        if (serveStaticFile(res, "index.html")) return;
        return sendError(res, 404, "static_missing", "web/index.html 不存在（请先运行模板 upgrade/install 覆盖前端）");
      }
      if (p === "/ui-shell.css") { if (serveStaticFile(res, "ui-shell.css")) return; }
      if (p === "/ui-shell.js") { if (serveStaticFile(res, "ui-shell.js")) return; }
      if (p === "/quick-icon.png" || p === "/favicon.ico") { if (serveStaticFile(res, "quick-icon.png")) return; }
    }

    // 客户端契约接口（三模式统一）：proxy 模式先尝试原生后端（目标网关项目等已原生实现），原生缺失/非 JSON 时由通用后端本地同构实现
    if (p === "/api/client-drift" || p === "/api/client-drift/recheck" || p === "/api/client-drift/rebaseline") {
      const isGet = p === "/api/client-drift" && m === "GET";
      const isPost = p !== "/api/client-drift" && m === "POST";
      if (isGet || isPost) {
        if (isPost) await readRawBody(req).catch(() => {});
        if (mode === "proxy" && nativeUpstream) {
          try {
            const nr = await rawHttpRequest(nativeUpstream + p + url.search, { method: m, headers: { Accept: "application/json", Cookie: String(req.headers.cookie || ""), "X-Console-CSRF": "1", Origin: nativeUpstream, Referer: nativeUpstream + "/" }, timeoutMs: 15000, stream: false });
            const nct = String(nr.headers["content-type"] || "");
            if (nr.status === 200 && nct.includes("json")) {
              const parsed = JSON.parse(nr.buf.toString("utf8"));
              return sendJSON(res, 200, parsed);
            }
          } catch { /* 原生无该接口/不可达 → 走本地同构实现 */ }
        }
        try {
          let out;
          if (isGet) out = await clientContract.getDrift({ force: url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true" });
          else if (p === "/api/client-drift/recheck") out = await clientContract.recheck();
          else out = await clientContract.rebaseline();
          return sendJSON(res, 200, out);
        } catch (e) {
          return sendError(res, 500, "client_contract_error", e.message || String(e));
        }
      }
      return sendError(res, 405, "method_not_allowed", "客户端契约接口仅支持 GET /api/client-drift 与 POST /api/client-drift/recheck|rebaseline");
    }

    // 本地控制台元信息（不转发原生）
    if (p === "/api/console/project-config" && m === "GET") {
      return sendJSON(res, 200, { ok: true, name: config.name, mode, consoleVersion: config.version, upstream: mode === "proxy" ? nativeUpstream : undefined });
    }

    // mode=proxy：其余 /v1/*、/admin/api/*、/api/* 默认原样转发到原生后端；存在 project-adapter.mjs 时先执行 handleCustom 钩子（返回 null / __passThrough 放行原生）
    if (mode === "proxy") {
      if (p.startsWith("/v1/") || p.startsWith("/admin/") || p.startsWith("/api/")) {
        const needBody = ["POST", "PUT", "PATCH", "DELETE"].includes(m);
        let rawBody = null, bodyRead = false;
        if (fs.existsSync(path.join(root, "project-adapter.mjs"))) {
          await ensureCustomAdapter();
          const ad = customCache.adapter;
          if (ad?.loadError) return sendError(res, 500, "project_adapter_load_error", `项目微调模块 project-adapter.mjs 加载失败：${ad.loadError}`);
          if (ad && typeof ad.handleCustom === "function") {
            if (needBody) { rawBody = await readRawBody(req); bodyRead = true; }
            let parsedBody = null;
            if (rawBody && rawBody.length) { try { parsedBody = JSON.parse(rawBody.toString("utf8")); } catch { parsedBody = null; } }
            const rawCustom = await ad.handleCustom(m, p, { query: url.searchParams, body: parsedBody, rawBody, headers: req.headers });
            if (rawCustom !== null && rawCustom !== undefined) {
              const custom = unwrapCustom(rawCustom);
              if (!(custom.status === 200 && custom.body && custom.body.__passThrough === true)) {
                return sendJSON(res, custom.status || 200, custom.body ?? {}, custom.headers || {});
              }
            }
          }
        }
        if (needBody && !bodyRead) { rawBody = await readRawBody(req); bodyRead = true; }
        return await proxyToNative(req, res, { method: m, pathWithQuery: (p + url.search), rawBody });
      }
      if (p === "/upstream-login" && m === "GET") {
        return await proxyToNative(req, res, { method: "GET", pathWithQuery: p + url.search, rawBody: null });
      }
      return sendError(res, 404, "not_found", `未找到: ${m} ${p}`);
    }

    // mode=adapter / mode=local：本地真实网关协议路由（OpenAI / Anthropic / Responses 转发）
    const isLocalProto = (p === "/v1/models" && m === "GET") || (p === "/v1/chat/completions" || p === "/v1/messages" || p === "/v1/responses" ? m === "POST" : false);
    if (isLocalProto && (mode === "local" || fileCfg.localGatewayEnabled === true)) {
      if (p === "/v1/models" && m === "GET") {
        const r = localGateway.listModelsForKey(req.headers);
        return sendJSON(res, r.status, r.body);
      }
      const rawBody = await readRawBody(req);
      const ip = String(req.socket.remoteAddress || "127.0.0.1");
      const r = await localGateway.handle({ method: m, path: p, headers: req.headers, rawBody, clientIp: ip });
      if (r.stream) {
        r.stream.on("error", (e) => { try { res.destroy(e); } catch { /* ignore */ } });
        res.on("close", () => { try { r.stream.destroy(); } catch { /* ignore */ } });
        res.writeHead(r.status, { ...(r.headers || {}), "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
        r.stream.pipe(res);
        return;
      }
      return sendJSON(res, r.status, r.body);
    }

    if (p.startsWith("/v1/") || p.startsWith("/admin/api/") || p.startsWith("/api/")) {
      await ensureCustomAdapter(); // 确保 project-adapter.mjs 最新版本已加载
      const body = ["POST", "PUT", "PATCH", "DELETE"].includes(m) ? await readBody(req) : null;
      const out = await dispatcher.handle({ method: m, path: p, query: url.searchParams, body });
      return sendJSON(res, out.status || 200, out.body ?? {}, out.headers || {});
    }

    return sendError(res, 404, "not_found", `未找到: ${m} ${p}`);
  } catch (e) {
    try { return sendError(res, e.status || 500, e.type || "internal_error", e.message || String(e)); } catch { /* socket closed */ }
  }
});

const pidFile = path.join(store.dir, "console.pid");
server.on("error", (e) => {
  console.error(`[generic-backend] 监听失败 ${host}:${port}: ${e.message || e}`);
  process.exit(1);
});

server.listen(port, host, () => {
  try {
    store.writeJSON("console.pid", { pid: process.pid, port: config.port, root, mode, startedAt: new Date().toISOString() });
  } catch { /* ignore pid file error */ }
  console.log(`[generic-backend] ${config.name} (${mode}模式) v${config.version}`);
  console.log(`[generic-backend] 监听 http://${host}:${port}  根目录=${root}  静态目录=${config.webDir}`);
  if (mode === "proxy") console.log(`[generic-backend] 原生后端上游=${nativeUpstream}`);
  if (mode === "adapter") console.log(`[generic-backend] 适配桥=${getProjectProfile().kind || "local"} 上游=${getProjectProfile().upstream || "-"}`);
});

function shutdown() {
  try {
    const cur = readJson(path.join(store.dir, "console.pid"), null);
    if (cur && Number(cur.pid) === process.pid) fs.unlinkSync(path.join(store.dir, "console.pid"));
  } catch { /* ignore */ }
  try { server.close(() => process.exit(0)); } catch { process.exit(0); }
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
