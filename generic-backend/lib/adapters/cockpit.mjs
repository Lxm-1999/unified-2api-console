// Cockpit Tools 多平台账号/额度/日志/模型桥（直接移植其多项目数据源与官方 CLI 能力）：
// 数据目录默认 ~/.antigravity_cockpit（或 ~/.cockpit_tools）：
// - 账号：<platform>_accounts.sqlite (summaries) + account_store.sqlite (account_records 含 codex/claude 额度)
//         + aws_quick_accounts.json 等；当前账号从 account_platform_state / account_index_state 读取。
// - 日志：codex_local_access_logs.sqlite (request_logs 上千条真实请求明细：状态/TTFT/Token/密钥名/模型)。
// - 模型：codex-client-models.cache.json + 可选实时 apiServiceUrl /v1/models。
// - 写操作（切号/刷新额度/标签）：桌面在线时走官方 cockpit-cli-bundled.exe --json；离线如实返回可读 503，绝不改加密库、绝不假成功。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { num, numOrNull, mapLimit, maskToken, stripSecrets, isoNow } from "../util.mjs";
import { normalizeModel } from "../normalize.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_CLI = "C:\\AI Agent 辅助\\Cockpit Tools\\app\\cockpit-cli-bundled.exe";
const PLATFORM_LABELS = {
  codex: "Codex", claude: "Claude", claude_manager: "Claude", cursor: "Cursor", github: "GitHub Copilot",
  "github-copilot": "GitHub Copilot", copilot: "GitHub Copilot", windsurf: "Windsurf", kiro: "Kiro",
  codebuddy: "CodeBuddy 国际", codebuddy_cn: "CodeBuddy 国内", qoder: "Qoder 国际", qoder_cn: "Qoder 国内",
  zcode: "ZCode", trae: "Trae", trae_cn: "Trae 国内", workbuddy: "WorkBuddy 国内", workbuddy_ai: "WorkBuddy 国际",
  antigravity: "Antigravity", antigravity_ide: "Antigravity IDE", grok: "Grok", minimaxcode: "MiniMax Code",
  aws_quick: "AWS Quick", t3code: "T3 Code", zed: "Zed",
};

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function openRo(file) {
  return new DatabaseSync(file, { readOnly: true });
}

function safeJsonParse(s, fallback = null) {
  try { return s ? JSON.parse(s) : fallback; } catch { return fallback; }
}

export function createCockpitAdapter(ctx) {
  const cfg = ctx.profile || {};
  const TIMEOUT = Number(cfg.timeoutMs || 30000);
  const dataDir = expandHome(cfg.dataDir || (fs.existsSync(path.join(os.homedir(), ".antigravity_cockpit")) ? path.join(os.homedir(), ".antigravity_cockpit") : path.join(os.homedir(), ".cockpit_tools")));
  const cliPath = cfg.cliPath || DEFAULT_CLI;
  const apiServiceUrl = String(cfg.apiServiceUrl || cfg.upstream || "").replace(/\/+$/, "");
  const apiServiceKey = String(cfg.apiServiceKey || cfg.token || "");

  let logCache = { at: 0, logs: [] };

  function ok(body) { return { body }; }
  function err(status, message, type = "cockpit_error") { return { status, body: { ok: false, error: { message, type } } }; }

  function queryRo(file, sql, ...rest) {
    const params = rest.length === 1 && Array.isArray(rest[0]) ? rest[0] : rest;
    if (!fs.existsSync(file)) return [];
    let db = null;
    try {
      db = openRo(file);
      return db.prepare(sql).all(...params).map((r) => ({ ...r }));
    } catch (e) {
      // 不同平台的 <p>_accounts.sqlite 表结构不完全相同（无 summaries 表属正常探测分支），其余异常打印告警
      if (!/no such table/i.test(String(e?.message || ""))) console.error("[cockpit] sqlite read failed:", path.basename(file), e.message || e);
      return [];
    }
    finally { try { db?.close(); } catch { /* ignore */ } }
  }

  function queryRoOne(file, sql, ...rest) {
    const rows = queryRo(file, sql, ...rest);
    return rows[0] || null;
  }

  function desktopAlive() {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dataDir, "server.json"), "utf8"));
      const pid = Number(s.pid);
      if (!pid) return false;
      process.kill(pid, 0);
      return true;
    } catch { return false; }
  }

  async function runCli(args, timeoutMs = TIMEOUT) {
    if (!fs.existsSync(cliPath)) throw Object.assign(new Error(`未找到 Cockpit CLI: ${cliPath}`), { status: 503, type: "cli_missing" });
    try {
      const { stdout } = await execFileAsync(cliPath, ["--json", ...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: "utf8" });
      try { return JSON.parse(stdout); } catch { return { raw: stdout }; }
    } catch (e) {
      const stderr = String(e.stderr || e.message || "").trim();
      const offline = /请启动.*Cockpit|积极拒绝|10061/.test(stderr);
      throw Object.assign(new Error(stderr.split("\n")[0] || "Cockpit CLI 执行失败"), { status: offline ? 503 : 400, type: offline ? "cockpit_offline" : "cockpit_cli_error" });
    }
  }

  function extractQuotaInfo(row, parsed) {
    const plan = row.plan_type || parsed?.plan_type || "";
    const q = parsed?.quota;
    if (!q && !plan) return { plan, quota: {} };
    if (q && typeof q === "object") {
      const raw = q.raw_data || {};
      const primary = raw.rate_limit?.primary_window || {};
      const usedPct = primary.used_percent ?? (q.hourly_window_present ? q.hourly_percentage : undefined);
      if (usedPct != null && Number.isFinite(Number(usedPct))) {
        const left = Math.max(0, Math.min(100, 100 - Number(usedPct)));
        return {
          plan,
          healthy: !(raw.rate_limit?.limit_reached && left <= 0),
          quota: {
            plan_type: plan, usedPercent: Number(usedPct), remainingPercent: left,
            apiDisplayMessage: `剩余 ${left.toFixed(left % 1 ? 1 : 0)}%${plan ? " · " + plan : ""}`,
            credits: [{ kind: "window", remain: left, total: 100 }],
            resetAt: primary.reset_at ? Number(primary.reset_at) * 1000 : null,
          },
        };
      }
      const bal = raw.credits?.balance;
      if (bal != null) return { plan, quota: { remaining: num(bal), apiDisplayMessage: `余额 ${bal}`, plan_type: plan } };
    }
    return { plan, quota: plan ? { apiDisplayMessage: String(plan), plan_type: plan } : {} };
  }

  function loadAccountsInternal() {
    const map = new Map();
    const currentByPlatform = new Map();
    for (const r of queryRo(path.join(dataDir, "account_store.sqlite"), "SELECT platform, current_account_id FROM account_platform_state")) {
      if (r.current_account_id) currentByPlatform.set(String(r.platform), String(r.current_account_id));
    }

    // 1) 各平台独立 <p>_accounts.sqlite summaries
    const dbs = fs.readdirSync(dataDir).filter((f) => /^[a-z0-9_]+_accounts\.sqlite$/i.test(f));
    for (const f of dbs) {
      const file = path.join(dataDir, f);
      const pHint = f.replace(/_accounts\.sqlite$/i, "");
      const rows = queryRo(file, "SELECT * FROM summaries ORDER BY position ASC, created_at ASC");
      for (const r of rows) {
        const platform = String(pHint);
        const payload = safeJsonParse(r.payload, {}) || {};
        const id = String(r.account_id || payload.id || "");
        if (!id) continue;
        map.set(platform + ":" + id, {
          _key: platform + ":" + id, _platform: platform, _rawId: id, _providerUserId: r.provider_user_id || "",
          slotId: id, label: String(r.name || r.email || payload.email || payload.display_name || id),
          email: r.email || payload.email || "", planType: r.plan_type || payload.plan_type || "",
          lastUsed: r.last_used ? num(r.last_used) * (num(r.last_used) > 1e11 ? 0.001 : 1) : 0,
          createdAtMs: r.created_at ? num(r.created_at) * (num(r.created_at) > 1e11 ? 0.001 : 1) : null,
          subscriptionUntil: r.subscription_active_until || null,
          tags: Array.isArray(payload.tags) ? payload.tags : [],
        });
      }
      const stRow = queryRoOne(file, "SELECT state FROM account_index_state LIMIT 1");
      const stJson = stRow ? safeJsonParse(stRow.state, {}) : {};
      if (stJson?.current_id && !currentByPlatform.has(pHint)) currentByPlatform.set(pHint, String(stJson.current_id));
    }

    // 2) account_store.sqlite（codex/claude 统一索引，含 quota 缓存）
    const recs = queryRo(path.join(dataDir, "account_store.sqlite"), "SELECT * FROM account_records");
    for (const r of recs) {
      const platform = String(r.platform || "");
      const id = String(r.id || "");
      if (!id) continue;
      const aj = safeJsonParse(r.account_json, {}) || {};
      const qi = extractQuotaInfo(r, aj);
      const prev = map.get(platform + ":" + id);
      map.set(platform + ":" + id, {
        ...(prev || {}),
        _key: platform + ":" + id, _platform: platform, _rawId: id,
        slotId: id, label: String(r.display_name || r.email || prev?.label || id),
        email: r.email || prev?.email || "", planType: r.plan_type || qi.plan || prev?.planType || "",
        authMode: r.auth_mode || aj.auth_mode || "", tags: Array.isArray(aj.tags) ? aj.tags : (prev?.tags || []),
        quota: qi.quota, healthy: qi.healthy !== false,
      });
    }

    // 3) JSON 账号文件（aws_quick_accounts.json 等）
    for (const f of fs.readdirSync(dataDir).filter((f) => /^[a-z0-9_]+_accounts\.json$/i.test(f))) {
      const j = safeJsonParse(fs.readFileSync(path.join(dataDir, f), "utf8"), null);
      const platform = f.replace(/_accounts\.json$/i, "");
      const list = Array.isArray(j?.accounts) ? j.accounts : (Array.isArray(j) ? j : []);
      if (j?.current_account_id && !currentByPlatform.has(platform)) currentByPlatform.set(platform, String(j.current_account_id));
      for (const a of list) {
        const id = String(a.id || a.account_id || "");
        if (!id) continue;
        const key = platform + ":" + id;
        if (map.has(key)) continue; // sqlite 优先（更全/更新）
        const rem = a.quota_raw?.remaining ?? a.quota_raw?.credits;
        map.set(key, {
          _key: key, _platform: platform, _rawId: id, slotId: id, label: String(a.email || a.label || id),
          email: a.email || "", planType: a.plan_type || "", tags: [],
          quota: rem != null ? { remaining: num(rem), apiDisplayMessage: `${rem}` } : (a.plan_type ? { apiDisplayMessage: String(a.plan_type) } : {}),
        });
      }
    }

    const out = [];
    for (const rec of map.values()) {
      const isCur = currentByPlatform.get(rec._platform) === rec._rawId;
      const platformLabel = PLATFORM_LABELS[rec._platform] || rec._platform;
      out.push({
        slotId: rec.slotId,
        label: rec.label,
        enabled: true, healthy: rec.healthy !== false, status: rec.healthy === false ? "error" : "ok",
        maskedKey: rec.email && rec.email.length > 3 ? rec.email.slice(0, 2) + "***" : maskToken(rec._rawId),
        authType: rec.authMode || "oauth",
        group: rec.tags?.length ? String(rec.tags[0]) : null,
        pool: rec._platform, platform: rec._platform, platformLabel,
        isCurrent: isCur,
        identity: { userEmail: rec.email, displayName: rec.label, planType: rec.planType },
        quota: { ...(rec.quota || {}), membershipType: rec.planType || undefined, apiDisplayMessage: isCur && !rec.quota?.apiDisplayMessage ? `当前 · ${rec.planType || platformLabel}` : (rec.quota?.apiDisplayMessage || (rec.planType ? String(rec.planType) : platformLabel)) },
      });
    }
    // 按平台分组排序、同平台当前账号排最前
    out.sort((a, b) => (a.platform === b.platform ? (b.isCurrent - a.isCurrent || a.label.localeCompare(b.label)) : a.platform.localeCompare(b.platform)));
    return out;
  }

  function mapLogRow(r) {
    return {
      id: "ck_" + r.id,
      startedAt: new Date(num(r.timestamp, Date.now())).toISOString(),
      httpStatus: num(r.http_status, r.success ? 200 : 500),
      isError: r.success === 0 || r.success === false,
      status: (r.success === 0 || r.success === false) ? "error" : "ok",
      model_id: r.model_id, requested_model: r.requested_model || r.model_id, upstream_model: r.upstream_model,
      duration_ms: r.latency_ms, latencyMs: r.latency_ms, first_response_ms: r.first_response_ms,
      input_tokens: r.input_tokens, output_tokens: r.output_tokens, cached_tokens: r.cached_tokens, reasoning_tokens: r.reasoning_tokens,
      account: r.email || r.account_id, accountLabel: r.email || r.account_id, account_id: r.account_id || "",
      email: r.email || "",
      api_key_label: r.api_key_label || "", clientKeyName: r.api_key_label || "", clientKeyId: r.api_key_id ? String(r.api_key_id).slice(0, 16) : "",
      error_message: r.error_message || "", errorMessage: r.error_message || "",
      client: r.gateway_mode || "cockpit", protocol: "openai", stream: r.request_kind === "stream",
      reasoning_effort: r.reasoning_effort || undefined,
    };
  }

  function fetchLogsFromDb(sinceMs = 0, limit = 50000) {
    const file = path.join(dataDir, "codex_local_access_logs.sqlite");
    if (!fs.existsSync(file)) return [];
    const rows = queryRo(file, "SELECT id, timestamp, request_id, account_id, email, api_key_id, api_key_label, model_id, requested_model, upstream_model, success, http_status, error_message, latency_ms, input_tokens, output_tokens, cached_tokens, reasoning_tokens, first_response_ms, gateway_mode, request_kind, reasoning_effort FROM request_logs WHERE timestamp >= ? ORDER BY timestamp DESC LIMIT ?", sinceMs, limit);
    return rows.map(mapLogRow);
  }

  const adapter = {
    kind: "cockpit",
    dataDir,
    capabilities: {
      accountsWrite: false, keysOwnedByAdapter: false, localImport: false, oauth: false, cloudAgents: false,
      cloudSessions: false, chatAgents: false, proxyAssign: false, tasksSchedule: false, playground: apiServiceUrl.length > 0,
      settingsLocal: false, prompts: false, selfUpdate: false, modelSync: apiServiceUrl.length > 0, modelToggle: false,
      cockpitActions: true,
    },

    async getQuota() {
      if (!fs.existsSync(dataDir)) throw Object.assign(new Error(`未找到 Cockpit 数据目录 ${dataDir}`), { status: 503, type: "data_dir_missing" });
      const all = loadAccountsInternal();
      return { allAccounts: all, lbStrategy: "cockpit-managed" };
    },

    async getModels() {
      const map = new Map();
      // 本地 Codex 客户端模型缓存
      try {
        const c = JSON.parse(fs.readFileSync(path.join(dataDir, "codex-client-models.cache.json"), "utf8"));
        for (const m of c.models || []) {
          const id = String(m.id || m.slug || m.model || m.name || "");
          if (!id) continue;
          map.set(id, normalizeModel({ id, displayName: m.display_name || m.displayName || m.name || id, contextWindow: m.context_window, pool: "codex", efforts: m.supported_reasoning_levels?.map((x) => x.effort || x) || undefined }));
        }
      } catch { /* ignore */ }
      // 若配置了实时 API 服务，拉取真实网关模型目录（含更多平台）
      if (apiServiceUrl) {
        try {
          const httpMod = await import("../http-proxy.mjs");
          const r = await httpMod.httpJson(apiServiceUrl + "/v1/models", { headers: apiServiceKey ? { Authorization: `Bearer ${apiServiceKey}` } : {}, timeoutMs: 10000 });
          for (const m of r.data?.data || []) {
            const id = String(m.id || "");
            if (id) map.set(id, normalizeModel({ id, displayName: m.display_name || m.id, pool: m.owned_by || "cockpit-gateway" }));
          }
        } catch { /* offline api service fallback to cache */ }
      }
      const models = [...map.values()];
      return { models, disabledModels: models.filter((m) => !m.enabled).map((m) => m.id) };
    },

    async batchModels() {
      return err(501, "Cockpit 模型启停由各平台客户端/Codex 配置或网关模型映射管理，请使用 Cockpit 原生页面（当前控制台只读展示模型目录）", "not_supported");
    },

    async listClientKeys() {
      // 从真实请求账本提取出现过的网关 Key 标签与统计（只读；未配置的写操作返回明确提示）
      const rows = queryRo(path.join(dataDir, "codex_local_access_logs.sqlite"),
        "SELECT api_key_id, api_key_label, COUNT(*) AS requests, MAX(timestamp) AS last_ts, SUM(input_tokens) AS in_tok, SUM(output_tokens) AS out_tok FROM request_logs WHERE api_key_id IS NOT NULL AND api_key_id != '' GROUP BY api_key_id, api_key_label ORDER BY requests DESC LIMIT 100");
      return rows.map((r) => ({
        id: String(r.api_key_id).slice(0, 32), name: String(r.api_key_label || r.api_key_id).slice(0, 40),
        maskedToken: "（仅账本统计）", enabled: true, allowAllModels: true, allowedModels: [],
        accountGroup: null, maxRequests: null, expiresAt: null, isExpired: false, source: "cockpit-request-ledger",
        stats: { requests: num(r.requests), inputTokens: num(r.in_tok), outputTokens: num(r.out_tok), ...(r.last_ts ? { lastUsedAt: new Date(num(r.last_ts)).toISOString() } : {}) },
      }));
    },

    async createClientKey() {
      return err(apiServiceUrl ? 501 : 503, "Cockpit 网关密钥由其 API 服务台账签发；如需直接创建/吊销密钥，请在 project-adapter.json 配置 Cockpit API 服务地址后重试，或到 Cockpit Tools 原生「API 服务」页创建", "not_supported");
    },
    async updateClientKey() { return err(501, "Cockpit 只读账本密钥统计不支持在此修改；请用 Cockpit 原生 API 服务管理页", "not_supported"); },
    async deleteClientKey() { return err(501, "Cockpit 只读账本密钥统计不支持在此删除；请用 Cockpit 原生 API 服务管理页", "not_supported"); },
    async revealClientKey() { return err(501, "Cockpit 密钥明文不在只读日志库中，请到 Cockpit Tools 原生页面查看/复制", "not_supported"); },

    async getLogsRaw() {
      if (Date.now() - logCache.at > 1500) logCache = { at: Date.now(), logs: fetchLogsFromDb(0, 50000) };
      return logCache.logs.slice(0, 2000);
    },
    async clearLogs() {
      return err(501, "Cockpit 请求日志由 Cockpit 自身账本管理（只读接入），请到 Cockpit Tools 原生页面清理", "readonly_source");
    },

    async refreshQuotas({ body } = {}) {
      if (!desktopAlive()) return err(503, "Cockpit Tools 桌面端未运行。可先在 Cockpit Tools 启动后重试在线额度刷新（当前号池显示本地库已缓存的真实套餐/额度数据）", "cockpit_offline");
      const all = loadAccountsInternal();
      const targets = (body?.slotIds || []).length ? all.filter((a) => body.slotIds.includes(a.slotId)) : all.filter((a) => ["codex", "claude", "workbuddy", "codebuddy_cn", "zcode", "qoder"].includes(a.platform));
      let refreshed = 0, failed = 0;
      await mapLimit(targets.slice(0, 40), 2, async (a) => {
        try { await runCli(["account", "quota", a.platform, a._rawId || a.slotId, "--refresh"], 45000); refreshed++; }
        catch { failed++; }
      });
      return { refreshed, failed };
    },

    async recheckAccount(slotId) {
      const all = loadAccountsInternal();
      const acc = all.find((a) => a.slotId === slotId);
      if (!acc) return err(404, "Cockpit 账号不存在", "not_found");
      if (!desktopAlive()) return err(503, "Cockpit Tools 桌面端未运行，无法在线刷新该账号额度（本地缓存数据照常显示）", "cockpit_offline");
      try {
        const r = await runCli(["account", "quota", acc.platform, acc.slotId, "--refresh"], 60000);
        return ok({ ok: true, recovered: true, quota: stripSecrets(r), slot: acc });
      } catch (e) {
        return err(e.status || 500, e.message, e.type || "recheck_failed");
      }
    },

    async updateAccount(slotId, { body }) {
      const b = body || {};
      const all = loadAccountsInternal();
      const acc = all.find((a) => a.slotId === slotId);
      if (!acc) return err(404, "Cockpit 账号不存在", "not_found");
      if (b.switchCurrent === true) {
        if (!desktopAlive()) return err(503, "Cockpit Tools 桌面端未运行，无法切换账号", "cockpit_offline");
        try { await runCli(["account", "switch", acc.platform, acc.slotId], 45000); return ok({ ok: true, switched: true }); }
        catch (e) { return err(e.status || 500, e.message, e.type); }
      }
      if ("group" in b || "tags" in b) {
        if (!desktopAlive()) return err(503, "Cockpit Tools 桌面端未运行，无法修改账号标签/分组", "cockpit_offline");
        if (acc.platform !== "codex") return err(400, "Cockpit CLI 标签/分组修改仅支持 Codex 账号", "not_supported");
        try {
          if ("tags" in b && Array.isArray(b.tags)) await runCli(["account", "tags", acc.slotId, ...b.tags.flatMap((t) => ["--add", String(t)])]);
          if ("group" in b && b.group) {
            await runCli(["account", "group", "add", String(b.group), acc.slotId]);
          }
          return ok({ ok: true });
        } catch (e) { return err(e.status || 500, e.message, e.type); }
      }
      return err(400, "Cockpit 账号不支持直接改启停开关；支持切号（switchCurrent:true）与 Codex 标签/分组修改，请按需使用", "unsupported_update");
    },

    async createAccount() {
      return err(501, "Cockpit 账号来自各平台客户端登录态与官方 OAuth，不在通用侧车直接写入加密账号库。请到 Cockpit Tools 桌面端登录/导入账号（离线库中的真实账号会自动同步到本控制台）", "not_supported");
    },
    async deleteAccount() {
      return err(501, "为避免损坏 Cockpit 加密账号库，请到 Cockpit Tools 原生页面删除账号（本控制台不直接改其加密库）", "not_supported");
    },

    async listGroupNames() {
      try {
        const rows = queryRo(path.join(dataDir, "account_groups.sqlite"), "SELECT * FROM collections LIMIT 100");
        const names = rows.map((r) => String(r.name || r.title || r.label || r.id || "")).filter(Boolean);
        if (names.length) return names;
      } catch { /* ignore */ }
      const all = loadAccountsInternal();
      return [...new Set(all.map((a) => a.group).filter(Boolean))];
    },
    async createGroup() { return err(501, "Cockpit 分组请在桌面端或 Codex 分组管理内创建", "not_supported"); },
    async renameGroup() { return err(501, "Cockpit 分组重命名请在桌面端操作", "not_supported"); },
    async deleteGroup() { return err(501, "Cockpit 分组删除请在桌面端操作", "not_supported"); },

    async playground({ body }) {
      if (!apiServiceUrl) return err(501, "未配置 Cockpit API 服务地址（apiServiceUrl）。Cockpit 多平台在线测试需要其 API 服务网关在线", "not_configured");
      const model = String(body?.model || "").trim(), prompt = String(body?.prompt || "").trim();
      if (!model || !prompt) return err(400, "model 和 prompt 不能为空", "invalid_request");
      const { httpJson } = await import("../http-proxy.mjs");
      const r = await httpJson(apiServiceUrl + "/v1/chat/completions", {
        method: "POST", timeoutMs: 120000,
        headers: { "Content-Type": "application/json", ...(apiServiceKey ? { Authorization: `Bearer ${apiServiceKey}` } : {}) },
        body: { model, messages: [{ role: "user", content: prompt }], stream: false },
      });
      if (!r.data || r.status >= 400) return err(r.status >= 400 ? r.status : 502, `Cockpit API 服务测试失败: ${r.data?.error?.message || r.status}`, "upstream_error");
      return ok(r.data);
    },

    async getVersion() {
      let v = "1.6.8";
      try { const s = JSON.parse(fs.readFileSync(path.join(dataDir, "server.json"), "utf8")); if (s.version) v = String(s.version); } catch { /* ignore */ }
      return { ok: true, currentVersion: v, latestVersion: v, hasUpdate: false, releaseNotes: "", releaseUrl: "", repo: "jlcodes99/cockpit-tools", updateInProgress: false, selfUpdate: { enabled: false, canApply: false, canRollback: false, builtinVersion: v, currentVersion: v, reason: "Cockpit Tools 由其桌面端更新器管理", supervised: false } };
    },

    async getSettings() {
      return { lbStrategy: "quota-aware", maxInflightPerSlot: 0, egressProxyMode: "system", egressProxyUrl: "", cockpitDir: dataDir, desktopRunning: desktopAlive(), cliPath, apiServiceUrl: apiServiceUrl || null, source: "cockpit-readonly-bridge" };
    },

    async handleCustom(method, p, { body } = {}) {
      if (method === "POST" && p === "/v1/admin/cockpit/switch") return adapter.updateAccount(String(body?.slotId || ""), { body: { switchCurrent: true } });
      return null;
    },
  };

  return adapter;
}
