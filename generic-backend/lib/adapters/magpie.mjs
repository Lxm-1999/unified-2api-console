// Magpie 多供应商/多 Agent 网关适配桥（接口经真实 Magpie 0.1.7099 隔离沙箱实测校准）：
// - 网关端口（默认 127.0.0.1:3425）：/v1/models、/v1/magpie/keys（增删/掩码/明文创建返回）、/v1/magpie/quotas、
//   /v1/magpie/usage、/v1/magpie/usage/requests、/v1/chat/completions（在线测试）
// - 管理页面端口（magpie web）：/api/providers（供应商 off/on/save/delete/models 动作）、/api/keys/add（加子 Key）、
//   /api/settings（局部 patch）、/api/settings/disabled-models（{models:[...]} 真实禁用并从网关 /v1/models 剔除）。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { httpJson } from "../http-proxy.mjs";
import { num, numOrNull, maskToken, isoNow } from "../util.mjs";
import { normalizeModel, maskProxyUrl } from "../normalize.mjs";

const DEFAULT_MAGPIE_COM = "C:\\AI Agent 辅助\\Magpie\\app\\magpie.com";

export function createMagpieAdapter(ctx) {
  const cfg = ctx.profile || {};
  const TIMEOUT = Number(cfg.timeoutMs || 30000);

  // 读取 configDir/gateway.json 获取默认网关地址（若未显式配置）
  let gwUrl = String(cfg.gatewayUrl || cfg.upstream || "").replace(/\/+$/, "");
  let adUrl = String(cfg.adminUrl || cfg.webUrl || "").replace(/\/+$/, "");
  const webKey = String(cfg.webKey || process.env.MAGPIE_WEB_KEY || "");
  let gwKey = String(cfg.gatewayKey || cfg.apiKey || "");
  let autoStarted = false;
  let startPromise = null;

  function resolveConfigDir() {
    if (cfg.configDir) return path.resolve(ctx.rootDir, cfg.configDir);
    const home = process.env.USERPROFILE || process.env.HOME || "";
    return path.join(home, ".config", "magpie");
  }

  function refreshGwFromFile() {
    if (gwUrl) return;
    try {
      const g = JSON.parse(fs.readFileSync(path.join(resolveConfigDir(), "gateway.json"), "utf8"));
      if (g.addr) gwUrl = ("http://" + String(g.addr).replace(/^https?:\/\//, "")).replace(/\/+$/, "");
    } catch { /* ignore */ }
    if (!gwUrl) gwUrl = "http://127.0.0.1:3425";
  }
  refreshGwFromFile();

  function ok(body) { return { body }; }
  function err(status, message, type = "adapter_error") { return { status, body: { ok: false, error: { message, type } } }; }

  // 网关 HTTP（loopback 本机默认免 key；401 时自动用网关密钥重试或新建在线测试 Key）
  let fallbackKeyPromise = null;
  async function ensureGatewayKey() {
    if (gwKey) return gwKey;
    if (!fallbackKeyPromise) {
      fallbackKeyPromise = (async () => {
        const r = await httpJson(gwUrl + "/v1/magpie/keys", { method: "POST", headers: { "Content-Type": "application/json" }, body: { name: "统一控制台调用", ttl: "720h" }, timeoutMs: 15000 });
        const k = r.data?.key;
        if (typeof k === "string" && k.startsWith("sk-")) { gwKey = k; return k; }
        throw new Error(`创建 Magpie 网关调用密钥失败: HTTP ${r.status}`);
      })().finally(() => { fallbackKeyPromise = null; });
    }
    return fallbackKeyPromise;
  }

  async function gw(method, p, { body, query, timeoutMs, raw } = {}) {
    refreshGwFromFile();
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query || {})) if (v != null) qs.set(k, String(v));
    const url = gwUrl + p + (qs.toString() ? "?" + qs.toString() : "");
    const doFetch = (tok) => httpJson(url, { method, body, headers: tok ? { Authorization: `Bearer ${tok}` } : {}, timeoutMs: timeoutMs || TIMEOUT });
    let r = await doFetch(gwKey || "");
    if (r.status === 401 && !gwKey) {
      const t = await ensureGatewayKey().catch(() => "");
      if (t) r = await doFetch(t);
    }
    if (raw) return r;
    if (r.status === 0) throw Object.assign(new Error(`Magpie 网关不可达（${gwUrl}）：${r.error || "连接失败"}`), { status: 503, type: "upstream_unreachable" });
    if (r.status >= 400) throw Object.assign(new Error(r.data?.error?.message || `Magpie 网关返回 HTTP ${r.status}`), { status: r.status, type: "upstream_error" });
    return r.data;
  }

  // 管理页面会话 cookie 管理
  let cookieStr = "", loginAt = 0;
  let internalWebKey = webKey;
  async function admLogin() {
    if (!adUrl) throw Object.assign(new Error("未配置 Magpie 管理页面地址 adminUrl（可在 project-adapter.json 设置 adminUrl，或开启 autoStart 自动拉起 magpie web）"), { status: 503, type: "admin_url_missing" });
    const key = internalWebKey || webKey;
    if (!key) throw Object.assign(new Error("未配置 Magpie 管理密钥 webKey（对应 MAGPIE_WEB_KEY）"), { status: 503, type: "webkey_missing" });
    // 用原始 socket 抓 Set-Cookie（httpJson 只保留单值头，这里直接解析）
    const r = await fetchRawSetCookie(adUrl + "/api/settings?k=" + encodeURIComponent(key));
    cookieStr = r.cookie;
    loginAt = Date.now();
    if (!cookieStr) throw Object.assign(new Error(`Magpie 管理页登录失败（HTTP ${r.status}）`), { status: 502, type: "magpie_login_failed" });
  }

  async function fetchRawSetCookie(url) {
    // 用原生 http 模块获取完整 Set-Cookie 数组
    const http = await import("node:http");
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const req = http.get({ hostname: u.hostname, port: Number(u.port), path: u.pathname + u.search, timeout: 15000 }, (res) => {
        res.resume();
        res.on("end", () => {
          const sc = res.headers["set-cookie"] || [];
          const cookie = sc.map((s) => s.split(";")[0]).join("; ");
          resolve({ status: res.statusCode, cookie });
        });
      });
      req.on("error", reject);
      req.on("timeout", () => { req.destroy(new Error("登录请求超时")); });
    });
  }

  async function adm(method, p, { body, query, retry = true } = {}) {
    if (!cookieStr || Date.now() - loginAt > 12 * 3600 * 1000) await admLogin();
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query || {})) if (v != null) qs.set(k, String(v));
    const r = await httpJson(adUrl + p + (qs.toString() ? "?" + qs.toString() : ""), {
      method, body, timeoutMs: TIMEOUT, headers: { Cookie: cookieStr },
    });
    if (r.status === 401 && retry) { cookieStr = ""; await admLogin(); return adm(method, p, { body, query, retry: false }); }
    if (r.status === 0) throw Object.assign(new Error(`Magpie 管理端不可达（${adUrl}）：${r.error || "连接失败"}`), { status: 503, type: "upstream_unreachable" });
    if (r.status >= 400) throw Object.assign(new Error(r.data?.error || r.data?.error?.message || `Magpie 管理端 HTTP ${r.status}`), { status: r.status, type: "upstream_error" });
    return r.data;
  }

  // 可选自动拉起无头 magpie web（隔离 --gateway 模式，不弹主窗口、不接管各 Agent 配置）
  async function ensureRunning() {
    try {
      const r = await httpJson(gwUrl + "/v1/models", { timeoutMs: 2000 });
      if (r.status === 200) return true;
    } catch { /* not running */ }
    if (cfg.autoStart === false || autoStarted) return false;
    if (startPromise) return startPromise;
    startPromise = (async () => {
      const exe = cfg.exePath || DEFAULT_MAGPIE_COM;
      if (!fs.existsSync(exe)) throw new Error(`未找到 Magpie 可执行文件: ${exe}`);
      const wk = webKey || internalWebKey || ("tpl" + crypto.randomBytes(12).toString("hex"));
      internalWebKey = wk;
      const adminPort = Number(cfg.adminPort) || await freePortLocal(13000);
      let gwPort = Number(cfg.gatewayPort) || 0;
      try { const u = new URL(gwUrl); if ((u.hostname === "127.0.0.1" || u.hostname === "localhost") && Number(u.port) !== 3425) gwPort = gwPort || Number(u.port); } catch { /* ignore */ }
      if (!gwPort) gwPort = await freePortLocal(13500);
      // serve --web 单进程同时提供网关与管理页；MAGPIE_ADDR 是官方网关监听地址输入环境变量（gateway.json 仅为运行时输出）
      const env = { ...process.env, MAGPIE_WEB_KEY: wk, MAGPIE_NO_STATS: "1", MAGPIE_ADDR: `127.0.0.1:${gwPort}` };
      const child = spawn(exe, ["serve", `--web=127.0.0.1:${adminPort}`], {
        cwd: path.dirname(exe), env, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      });
      // 从 stdout 解析管理页地址与网关地址
      await new Promise((resolve) => {
        let buf = "", done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        const t = setTimeout(finish, 20000);
        const onData = (d) => {
          buf += d.toString("utf8");
          const wm = buf.match(/magpie web on (https?:\/\/[^\s?]+)(?:\?k=(\S+))?/i);
          const gm = buf.match(/magpie gateway on (https?:\/\/\S+)/i);
          if (wm) { adUrl = wm[1].replace(/\/+$/, ""); if (wm[2]) cookieStr = ""; }
          if (gm) gwUrl = gm[1].replace(/\/+$/, "");
          if (wm || gm) { clearTimeout(t); setTimeout(finish, 800); }
        };
        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        child.once("exit", () => { clearTimeout(t); finish(); });
        child.unref();
        child.stdout?.unref?.(); child.stderr?.unref?.();
      });
      adUrl = adUrl || `http://127.0.0.1:${adminPort}`;
      gwUrl = `http://127.0.0.1:${gwPort}`;
      autoStarted = true;
      // 等待网关端口就绪（首次初始化模型目录可能需要几十秒）
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const h = await httpJson(gwUrl + "/v1/models", { timeoutMs: 3000 });
        if (h.status === 200 || h.status === 401) return true;
        await new Promise((r) => setTimeout(r, 1500));
      }
      return false;
    })().finally(() => { startPromise = null; });
    return startPromise;
  }

  async function freePortLocal(from) {
    const net = await import("node:net");
    for (let p = from; p < from + 300; p++) {
      const okFree = await new Promise((res) => {
        const s = net.createServer();
        s.once("error", () => res(false));
        s.once("listening", () => s.close(() => res(true)));
        s.listen(p, "127.0.0.1");
      });
      if (okFree) return p;
    }
    return from + Math.floor(Math.random() * 500);
  }

  // 合并 providers + settings.disabledModels 构建完整模型目录（含已禁用项以便重新启用）
  async function buildModels() {
    const [provs, settings] = await Promise.all([
      adm("GET", "/api/providers"),
      adm("GET", "/api/settings"),
    ]);
    const disabledSet = new Set((settings.disabledModels || []).map(String));
    const listMap = new Map();
    for (const p of provs.providers || []) {
      for (const m of p.models || []) {
        const mid = String(m.id || m.name || "");
        if (!mid) continue;
        const fullId = mid.includes("/") ? mid : `${p.id}/${mid}`;
        const on = m.on !== false && !disabledSet.has(fullId);
        listMap.set(fullId, normalizeModel({
          id: fullId, displayName: m.name || mid, enabled: on, pool: p.name || p.id, provider: p.id,
          context: m.context != null ? String(m.context) : undefined, contextWindow: m.context,
          maxOutput: m.output != null ? String(m.output) : undefined, efforts: m.efforts || undefined,
        }));
      }
    }
    // 叠加网关 /v1/models 中尚未出现在 providers[].models 里的模型
    try {
      const gm = await gw("GET", "/v1/models");
      for (const m of gm.data || []) {
        const id = String(m.id || "");
        if (!id) continue;
        const disabledHere = disabledSet.has(id);
        if (!listMap.has(id)) listMap.set(id, normalizeModel({ ...m, id, displayName: m.display_name || m.name || id, enabled: !disabledHere, pool: m.owned_by || "magpie" }));
        else if (!disabledHere && m.enabled !== false) { /* keep */ }
      }
    } catch { /* gateway models optional */ }
    // 确保 disabledSet 里有的项一定出现在目录中（状态为禁用）
    for (const id of disabledSet) if (!listMap.has(id)) listMap.set(id, normalizeModel({ id, enabled: false, pool: "magpie" }));
    const models = [...listMap.values()].map((m) => ({ ...m, enabled: !disabledSet.has(m.id) && m.enabled !== false }));
    const disabledModels = models.filter((m) => !m.enabled).map((m) => m.id);
    return { models, disabledModels };
  }

  async function getProviderAccountList() {
    const [provs, quotas] = await Promise.all([
      adm("GET", "/api/providers"),
      adm("GET", "/api/usage/quotas").catch(() => []),
    ]);
    const qList = Array.isArray(quotas) ? quotas : (Array.isArray(quotas?.data) ? quotas.data : []);
    return (provs.providers || []).map((p) => {
      const qRow = qList.find((q) => String(q.provider || q.id || "") === p.id) || null;
      const modelsOn = (p.models || []).filter((m) => m.on !== false).length;
      const lines = Array.isArray(qRow?.lines) ? qRow.lines : [];
      const leftLine = lines.find((l) => l && (l.left != null || l.remain != null));
      const remain = leftLine ? num(leftLine.left ?? leftLine.remain, null) : (qRow?.remaining != null ? num(qRow.remaining, null) : null);
      const subKeys = Array.isArray(p.keyList) ? p.keyList.filter((k) => k.on !== false).length : 0;
      return {
        slotId: String(p.id),
        label: String(p.name || p.id),
        enabled: !p.off, healthy: p.ready !== false,
        status: p.off ? "disabled" : "ok",
        maskedKey: p.key?.masked || (subKeys ? `${subKeys} 个密钥/账号` : (p.preset || p.id)),
        authType: p.preset ? "preset" : "provider",
        group: p.group || p.preset || null,
        proxyUrl: p.proxy || "",
        maskedProxy: p.proxy ? maskProxyUrl(p.proxy) : "",
        quota: {
          remaining: remain, apiDisplayMessage: remain != null ? `${remain} 剩余` : `${modelsOn} 个启用模型 · ${p.models?.length || 0} 模型`,
          credits: remain != null ? [{ kind: "base", remain, total: remain }] : undefined,
          subKeys,
        },
      };
    });
  }

  function toClientKeyView(k) {
    return {
      id: String(k.id), name: String(k.name || "密钥"),
      maskedToken: typeof k.key === "string" ? k.key : maskToken(k.key),
      enabled: !k.expired && k.enabled !== false, allowAllModels: true, allowedModels: [],
      accountGroup: null, maxRequests: null, maxConcurrent: null, perIpMaxConcurrent: null,
      expiresAt: k.expires || null, isExpired: !!k.expired || (k.expires ? Date.parse(k.expires) < Date.now() : false),
      createdAt: isoNow(), source: "magpie-gateway",
    };
  }

  function ttlFromExpires(expiresAt) {
    if (!expiresAt) return "720h";
    const ms = Date.parse(expiresAt) - Date.now();
    if (!Number.isFinite(ms)) return "720h";
    const secs = Math.max(60, Math.min(720 * 3600, Math.floor(ms / 1000)));
    if (secs >= 3600 && secs % 3600 === 0) return Math.floor(secs / 3600) + "h";
    if (secs >= 60 && secs % 60 === 0) return Math.floor(secs / 60) + "m";
    return String(secs);
  }

  const adapter = {
    kind: "magpie",
    capabilities: {
      accountsWrite: true, keysOwnedByAdapter: true, localImport: false, oauth: false, cloudAgents: false,
      cloudSessions: false, chatAgents: false, proxyAssign: false, tasksSchedule: false, playground: true,
      settingsLocal: false, prompts: false, selfUpdate: false, modelSync: true, modelToggle: true, keyExpiresAt: true, keyModelWhitelist: false,
    },

    async getQuota({ force } = {}) {
      await ensureRunning();
      const all = await getProviderAccountList();
      return { allAccounts: all, lbStrategy: "quota-aware" };
    },

    async refreshQuotas() {
      await ensureRunning();
      const r = await gw("POST", "/v1/magpie/quotas/refresh", { body: {}, timeoutMs: 120000 }).catch((e) => ({ error: e.message }));
      return { refreshed: 1, raw: r };
    },

    async createAccount({ body }) {
      await ensureRunning();
      const b = body || {};
      const key = String(b.apiKey || b.key || "").trim();
      const baseUrl = String(b.baseUrl || b.chat || "").trim().replace(/\/+$/, "");
      const pid = String(b.providerId || b.provider || "").trim();
      if (pid && key) {
        // 向已有供应商添加一把真实子 Key（Magpie 原生多 Key 机制）
        await adm("POST", "/api/keys/add", { body: { id: pid, key, ...(b.label ? { name: String(b.label) } : {}) } });
        return ok({ ok: true, addedKey: true });
      }
      if (!key || !baseUrl) return err(400, "Magpie 新增供应商账号需提供 apiKey 与 baseUrl（新增供应商），或指定 providerId 向已有供应商添加 Key", "invalid_request");
      let slug = String(pid || b.slug || b.label || "custom").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || ("p-" + crypto.randomBytes(3).toString("hex"));
      const models = Array.isArray(b.models) ? b.models.map(String).filter(Boolean) : (b.model ? [String(b.model)] : []);
      const saveBody = { id: slug, name: String(b.label || b.name || slug), chat: baseUrl, key, models };
      await adm("POST", "/api/provider/save", { body: saveBody });
      return ok({ ok: true, slotId: slug });
    },

    async updateAccount(slotId, { body }) {
      await ensureRunning();
      const b = body || {};
      if ("enabled" in b) await adm("POST", b.enabled ? "/api/provider/on" : "/api/provider/off", { body: { id: String(slotId) } });
      const labelChanged = "label" in b;
      const proxyChanged = "proxyUrl" in b;
      if (labelChanged || proxyChanged) {
        const p = await findProvider(slotId);
        if (!p) return err(404, "供应商不存在", "not_found");
        // Magpie /api/provider/save 会整表覆盖供应商：必须带上原有 models / chat / key 等字段，避免改个备注把模型列表清空
        const existingModels = Array.isArray(p.models) ? p.models.map((m) => String(m.id || m)).filter(Boolean) : [];
        const saveBody = {
          id: String(slotId),
          name: labelChanged ? String(b.label || slotId) : (p.name || slotId),
          chat: p.chat || undefined,
          baseAPI: p.baseAPI || undefined,
          ...(proxyChanged ? { proxy: String(b.proxyUrl || "").trim() } : (p.proxy ? { proxy: p.proxy } : {})),
          ...(existingModels.length ? { models: existingModels } : {}),
        };
        await adm("POST", "/api/provider/save", { body: saveBody });
        // 回读确认模型列表未被清空
        const afterP = await findProvider(slotId);
        const afterCount = (afterP?.models || []).length;
        if (existingModels.length && afterCount === 0) {
          // 某些版本 save 不接受纯字符串 models，退化为调 provider/models 恢复列表或报错
          throw Object.assign(new Error(`Magpie 保存供应商后模型列表变为 0（原 ${existingModels.length} 个），已中止`), { status: 502 });
        }
      }
      return ok({ ok: true });
    },

    async deleteAccount(slotId) {
      await ensureRunning();
      await adm("POST", "/api/provider/delete", { body: { id: String(slotId) } });
      return ok({ ok: true });
    },

    async batchAccounts({ body }) {
      const b = body || {}, action = String(b.action || "");
      const ids = (b.slotIds || []).map(String);
      if (!["enable", "disable", "delete", "recheck", "set-proxy"].includes(action)) return err(400, `不支持的批量动作 ${action}`, "invalid_action");
      let okCount = 0, failedCount = 0;
      const reports = [];
      for (const id of ids) {
        try {
          if (action === "delete") await adapter.deleteAccount(id);
          else if (action === "enable" || action === "disable") await adapter.updateAccount(id, { body: { enabled: action === "enable" } });
          else if (action === "recheck") { await adapter.getQuota(); }
          else if (action === "set-proxy") await adapter.updateAccount(id, { body: { proxyUrl: (b.proxyUrls?.[0] ?? b.proxyUrl ?? "") } });
          okCount++; reports.push({ slotId: id, ok: true });
        } catch (e) { failedCount++; reports.push({ slotId: id, ok: false, message: e.message }); }
      }
      return ok({ ok: failedCount === 0, affected: ids.length, changed: okCount, okCount, failedCount, reports });
    },

    async recheckAccount(slotId) { return adapter.updateAccount(slotId, { body: {} }); },

    async exportAccounts({ body }) {
      const all = await getProviderAccountList();
      const ids = new Set((body?.slotIds || []).map(String));
      const list = all.filter((a) => !ids.size || ids.has(a.slotId));
      return ok({ ok: true, version: 1, exportedAt: isoNow(), credentials: [], exported_data: list, account_count: list.length });
    },

    async importAccounts() { return err(501, "Magpie 供应商导入请提供 {providerId, apiKey} 或 {providerId, apiKey, baseUrl} 通过添加账号接口", "not_supported"); },

    async listGroupNames() { return []; },

    async getModels() { await ensureRunning(); return buildModels(); },

    async batchModels({ body }) {
      await ensureRunning();
      const b = body || {};
      const eff = await buildModels();
      const allIds = [...new Set([...eff.models.map((m) => m.id), ...(b.allCatalogIds || []).map(String)])];
      const selected = new Set((b.models || []).map(String));
      const disabled = new Set(eff.disabledModels);
      const action = String(b.action || "");
      if (action === "enable") for (const id of selected) disabled.delete(id);
      else if (action === "disable") for (const id of selected) disabled.add(id);
      else if (action === "enable_all") disabled.clear();
      else if (action === "set_only_enabled") for (const id of allIds) { if (selected.has(id)) disabled.delete(id); else disabled.add(id); }
      else return err(400, "action 仅支持 enable/disable/enable_all/set_only_enabled", "invalid_action");
      const models = [...disabled];
      const saved = await adm("POST", "/api/settings/disabled-models", { body: { models } });
      const actual = Array.isArray(saved.disabledModels) ? saved.disabledModels : models;
      return ok({ ok: true, disabledModels: actual });
    },

    async syncModels() {
      await ensureRunning();
      const provs = await adm("GET", "/api/providers");
      const list = provs.providers || [];
      if (!list.length) return err(400, "Magpie 当前没有已配置的供应商，无法同步模型（可先添加供应商）", "no_providers");
      let synced = 0, failed = 0;
      const errors = [];
      for (const p of list) {
        if (p.off) continue;
        try { await adm("POST", "/api/provider/models", { body: { id: String(p.id) } }); synced++; }
        catch (e) { failed++; errors.push({ provider: p.id, message: e.message }); }
      }
      if (!synced && failed) return err(502, `模型同步全部失败：${errors[0]?.message || "上游无响应"}`, "sync_failed");
      return ok({ ok: true, synced, failed, errors });
    },

    async listClientKeys() {
      await ensureRunning();
      const r = await gw("GET", "/v1/magpie/keys");
      return (r.keys || []).map(toClientKeyView);
    },

    async createClientKey({ body }) {
      await ensureRunning();
      const b = body || {};
      const bodyKey = { name: String(b.name || "密钥"), ttl: ttlFromExpires(b.expiresAt) };
      const r = await gw("POST", "/v1/magpie/keys", { body: bodyKey });
      const rawToken = typeof r.key === "string" ? r.key : "";
      if (!rawToken) return err(502, "Magpie 创建网关 Key 未返回明文", "create_key_failed");
      return ok({ ok: true, key: { id: r.id, name: r.name, enabled: true, maskedToken: maskToken(rawToken), expiresAt: r.expires || null }, rawToken, createdKeyId: r.id });
    },

    async updateClientKey(id, { body }) {
      const b = body || {};
      // Magpie /v1/magpie/keys 支持创建(ttl)与吊销(DELETE)，不支持原地修改策略
      if ("enabled" in b && b.enabled === false) {
        await gw("DELETE", "/v1/magpie/keys/" + encodeURIComponent(String(id)));
        return ok({ ok: true, note: "Magpie 网关密钥停用即吊销（不可恢复）" });
      }
      if (b.enabled === true || "name" in b || "maxRequests" in b) {
        return err(400, "Magpie 网关密钥不支持原地修改（支持创建带有效期 Key 与删除吊销）", "not_supported_key_field");
      }
      return ok({ ok: true });
    },

    async deleteClientKey(id) {
      await gw("DELETE", "/v1/magpie/keys/" + encodeURIComponent(String(id)));
      return ok({ ok: true });
    },

    async revealClientKey(id) {
      // Magpie 列表只回掩码；检查管理端 /api/keys 是否存有明文（网关列表本身不含明文）
      return err(409, "Magpie 网关 Key 明文仅在创建时返回一次（列表只有掩码）。请复制刚创建时弹出的完整 Token", "plaintext_only_at_create");
    },

    async batchClientKeys({ body }) {
      const b = body || {};
      if (b.action !== "delete" && b.action !== "disable") return err(400, "Magpie 密钥批量操作支持 delete/disable（停用即吊销）", "invalid_action");
      let n = 0;
      for (const id of b.ids || []) { await adapter.deleteClientKey(String(id)); n++; }
      return ok({ ok: true, action: b.action, affectedCount: n });
    },

    async purgeExpiredClientKeys() {
      const raw = await gw("GET", "/v1/magpie/keys");
      const now = Date.now();
      const expired = (raw.keys || []).filter((k) => k.expired || (k.expires && Date.parse(k.expires) < now));
      for (const k of expired) await adapter.deleteClientKey(String(k.id)).catch(() => {});
      return ok({ ok: true, purgedCount: expired.length, remainingCount: (raw.keys || []).length - expired.length });
    },

    async getLogsRaw() {
      await ensureRunning();
      const r = await gw("GET", "/v1/magpie/usage/requests", { query: { period: "30d" } });
      return (r.rows || []).map((x) => ({ ...x, _isMagpie: true, credit: num(x.cost, 0) }));
    },

    async clearLogs() {
      await ensureRunning();
      const r = await adm("POST", "/api/usage/clear", { body: {} });
      return ok(r || { ok: true });
    },

    async getSettings() {
      await ensureRunning();
      const s = await adm("GET", "/api/settings");
      const { runtimeMemory, ...rest } = s || {};
      // 返回真实 Magpie 设置（附带统一展示用字段）
      return {
        lbStrategy: "quota-aware",
        maxInflightPerSlot: 0,
        egressProxyMode: "system",
        egressProxyUrl: "",
        ...rest,
        magpieDir: s.dir || "~/.config/magpie",
      };
    },

    async updateSettings({ body }) {
      await ensureRunning();
      const b = { ...(body || {}) };
      // 过滤统一控制台的展示用通用占位字段，只把真实存在的 Magpie 设置键写回
      const cur = await adm("GET", "/api/settings");
      const patch = {};
      for (const [k, v] of Object.entries(b)) {
        if (k in cur || k === "currency" || k === "lang" || k === "theme") patch[k] = v;
      }
      if (!Object.keys(patch).length) return err(400, "提交字段不是 Magpie 真实设置项（可提交如 currency/theme/lang/hiddenModels 等）", "invalid_setting");
      await adm("POST", "/api/settings", { body: patch });
      const after = await adm("GET", "/api/settings");
      // 回读校验：值必须真实写入
      for (const [k, v] of Object.entries(patch)) {
        if (JSON.stringify(after[k]) !== JSON.stringify(v)) {
          return err(400, `Magpie 设置项 ${k} 保存后回读不一致，未生效`, "setting_not_applied");
        }
      }
      return ok({ ok: true, settings: await adapter.getSettings() });
    },

    async playground({ body }) {
      await ensureRunning();
      const model = String(body?.model || "").trim();
      const prompt = String(body?.prompt || "").trim();
      if (!model || !prompt) return err(400, "model 和 prompt 不能为空", "invalid_request");
      refreshGwFromFile();
      const payload = { model, messages: [{ role: "user", content: prompt }], stream: false };
      let r = await gw("POST", "/v1/chat/completions", { body: payload, timeoutMs: 120000 });
      return ok(r);
    },

    async getVersion() {
      let ver = "unknown";
      try { const s = await adm("GET", "/api/settings"); ver = String(s.version || "unknown"); } catch { /* ignore */ }
      return { ok: true, currentVersion: ver, latestVersion: ver, hasUpdate: false, releaseNotes: "", releaseUrl: "", repo: "yetone/magpie-releases", updateInProgress: false, selfUpdate: { enabled: false, canApply: false, canRollback: false, builtinVersion: ver, currentVersion: ver, reason: "Magpie 通过其自身应用内更新器升级", supervised: false } };
    },

    async probeUpstream() {
      await ensureRunning();
      const h = await httpJson(gwUrl + "/v1/models", { timeoutMs: 4000 });
      return { ok: h.status === 200, status: h.status };
    },
  };

  async function findProvider(id) {
    const provs = await adm("GET", "/api/providers");
    return (provs.providers || []).find((p) => String(p.id) === String(id)) || null;
  }

  return adapter;
}
