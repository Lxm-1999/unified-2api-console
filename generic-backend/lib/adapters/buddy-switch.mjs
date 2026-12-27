// buddy-switch 引擎适配桥（按 qoder-trae-workbuddy-switch Rust 源码 api.rs / handlers.rs 逐接口对齐）。
// 支持作用域：wb-cn / wb-global / trae-cn / trae-global / qoder-cn / qoder-global，
// 以及外部额度 provider：doubao / loomy / raccoon。
// 原则：所有读都取引擎真实接口，所有写都直接调引擎真实 API 并回读；引擎不支持的能力明确返回 4xx/501，绝不写本地影子假成功。
import fs from "node:fs";
import path from "node:path";
import { num, numOrNull, maskToken, mapLimit, isoNow } from "../util.mjs";
import { maskProxyUrl, deriveModelCallId, deriveModelRate, normalizeModel } from "../normalize.mjs";
import { httpJson } from "../http-proxy.mjs";

const TASK_LABELS = {
  checkin: "签到", keepalive: "保活", activity: "活动任务", cat: "猫咪任务", travel: "出行任务",
  qoder_checkin: "Qoder 签到", qoder_keepalive: "Qoder 保活", trae_checkin: "Trae 签到", trae_jwt_refresh: "Trae JWT 刷新",
};

export function createBuddySwitchAdapter(ctx) {
  const cfg = ctx.profile || {};
  const UPSTREAM = String(cfg.upstream || ctx.profile?.upstream || "").replace(/\/+$/, "");
  const rawProvider = String(cfg.provider || "workbuddy").toLowerCase();
  let scope = String(cfg.scope || "");
  let family = "wb", extProvider = "", region = "cn";

  if (["doubao", "loomy", "raccoon"].includes(rawProvider) || scope.startsWith("ext-")) {
    family = "ext";
    extProvider = ["doubao", "loomy", "raccoon"].includes(rawProvider) ? rawProvider : scope.replace(/^ext-/, "");
  } else if (scope.startsWith("trae-") || rawProvider === "trae") {
    family = "trae"; region = scope.endsWith("global") ? "global" : (cfg.region === "global" ? "global" : "cn"); scope = "trae-" + region;
  } else if (scope.startsWith("qoder-") || rawProvider === "qoder") {
    family = "qoder"; region = scope.endsWith("global") ? "global" : (cfg.region === "global" ? "global" : "cn"); scope = "qoder-" + region;
  } else {
    family = "wb";
    region = scope.endsWith("global") || cfg.region === "global" ? "global" : "cn";
    scope = "wb-" + region;
  }
  const variant = cfg.variant || (region === "global" ? "global_trae_merged" : "trae_merged");
  const TIMEOUT = Math.max(3000, Number(cfg.timeoutMs || 30000));
  let extApiKeyCache = { at: 0, key: "" };
  const playgroundKeyCache = { id: "", token: "", name: "统一控制台在线测试" };

  function ok(resBody) { return { body: resBody }; }
  function err(status, message, type = "adapter_upstream_error") {
    return { status, body: { ok: false, error: { message, type } } };
  }

  async function eng(method, p, { body, query, timeoutMs } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
    const url = UPSTREAM + p + (qs.toString() ? "?" + qs.toString() : "");
    const r = await httpJson(url, { method, body, timeoutMs: timeoutMs || TIMEOUT });
    const text = (r.text || "").trim();
    if (r.status === 0) throw Object.assign(new Error(`buddy-switch 引擎不可达（${UPSTREAM}）：${r.error || "连接失败"}`), { status: 502, type: "upstream_unreachable" });
    const looksHtml = /^<!doctype html|^<html/i.test(text);
    if (looksHtml) throw Object.assign(new Error(`引擎接口 ${p} 返回了 HTML 页面（接口不存在）`), { status: 404, type: "engine_route_not_found" });
    if (r.data && typeof r.data === "object" && r.data.ok === false && (r.data.error || r.data.message)) {
      const msg = String(r.data.error || r.data.message);
      throw Object.assign(new Error(msg), { status: r.status >= 400 && r.status < 600 ? r.status : 400, type: "engine_rejected" });
    }
    if (r.status >= 400) {
      const msg = r.data?.error?.message || r.data?.error || r.data?.message || text.slice(0, 200) || `HTTP ${r.status}`;
      throw Object.assign(new Error(typeof msg === "string" ? msg : JSON.stringify(msg)), { status: r.status, type: "upstream_error" });
    }
    if (r.data === null) throw Object.assign(new Error(`引擎接口 ${p} 未返回合法 JSON`), { status: 502, type: "bad_upstream_json" });
    return r.data;
  }

  async function engSafe(method, p, opts) {
    try { return { ok: true, data: await eng(method, p, opts) }; }
    catch (e) { return { ok: false, status: e.status || 502, error: e.message || String(e) }; }
  }

  async function refreshExtKey() {
    if (family !== "ext") return "";
    if (extApiKeyCache.key && Date.now() - extApiKeyCache.at < 30000) return extApiKeyCache.key;
    const st = await eng("GET", "/api/external-gateway/status", { query: { provider: extProvider } });
    extApiKeyCache = { at: Date.now(), key: String(st.apiKey || "") };
    return extApiKeyCache.key;
  }

  // ---------- 账号读取与映射（合并账号库 + 网关池状态 + 排除名单） ----------
  function mapPoolStatus(poolRow, a, familyKind) {
    const now = Date.now();
    const status = String(poolRow?.status || "");
    const coolingUntil = num(poolRow?.cooldownUntil, 0);
    const cooldownRemainingMs = coolingUntil > now ? coolingUntil - now : num(a?.cooldownRemainingMs, 0);
    const excluded = poolRow?.excluded === true;
    const disabledAuth = status === "disabled" || status === "expired";
    const needsRelogin = a?.needsRelogin === true || poolRow?.needsRelogin === true || status === "expired";
    const enabled = familyKind === "ext" ? true : !excluded;
    const healthy = !needsRelogin && !disabledAuth && a?.error !== true;
    const stLabel = excluded ? "disabled" : (cooldownRemainingMs > 0 || status === "cooling" ? "cooling" : (needsRelogin ? "reauth" : (disabledAuth ? "disabled" : (healthy ? "ok" : "error"))));
    return { enabled, healthy, cooldownRemainingMs, status: stLabel };
  }

  async function getAccountsInternal(force = false) {
    if (family === "wb") {
      const [accRes, gw] = await Promise.all([
        eng("GET", "/api/accounts/list", { query: { scope } }),
        engSafe("GET", "/api/gateway/status"),
      ]);
      const list = Array.isArray(accRes.accounts) ? accRes.accounts : (Array.isArray(accRes) ? accRes : []);
      const pool = gw.ok && Array.isArray(gw.data?.accounts) ? gw.data.accounts : [];
      return list.map((a, i) => {
        const id = String(a.id || a.uid || i);
        const uid = String(a.uid || a.id || id);
        const pr = pool.find((p) => String(p.uid) === uid || String(p.uid) === id) || null;
        const st = mapPoolStatus(pr, a, "wb");
        const nick = typeof a.nickname === "string" ? a.nickname : "";
        const credits = pr && pr.credits != null ? num(pr.credits) : null;
        return {
          slotId: id, _uid: uid, _accountId: id, label: String(a.remark || a.name || nick || a.email || uid),
          enabled: st.enabled, healthy: st.healthy, status: st.status, cooldownRemainingMs: st.cooldownRemainingMs,
          maskedKey: a.maskedKey || ("uid " + uid.slice(-4)), authType: "oauth",
          group: a.group ?? a.groupName ?? null,
          quota: credits !== null ? { remaining: credits, apiDisplayMessage: `${credits} 积分`, credits: [{ kind: "base", remain: credits, total: credits }] } : (a.quota || {}),
          needsRelogin: a.needsRelogin === true, expiresAt: a.expiresAt || null,
        };
      });
    }
    if (family === "trae") {
      const [ov, gw] = await Promise.all([
        eng("GET", "/api/trae/accounts", { query: { variant } }),
        engSafe("GET", "/api/trae/gateway/status", { query: { variant } }),
      ]);
      const list = Array.isArray(ov.accounts) ? ov.accounts : [];
      const groups = Array.isArray(ov.groups) ? ov.groups : [];
      const gName = (gid) => gid == null ? null : (groups.find((g) => String(g.id ?? g.groupId) === String(gid))?.name || String(gid));
      const pool = gw.ok && Array.isArray(gw.data?.accounts) ? gw.data.accounts : (gw.ok && Array.isArray(gw.data?.pool?.accounts) ? gw.data.pool.accounts : []);
      return list.map((a, i) => {
        const uid = String(a.userId || a.uid || a.id || i);
        const pr = pool.find((p) => String(p.uid || p.userId) === uid) || null;
        const st = mapPoolStatus(pr, a, "trae");
        const rem = a.remainingCredits != null ? num(a.remainingCredits) : (pr && pr.credits != null ? num(pr.credits) : null);
        const cdUntil = a.cooldownUntil || a.cooldown_until || 0;
        return {
          slotId: uid, _uid: uid, _userId: uid, label: String(a.remark || a.name || uid),
          enabled: st.enabled, healthy: st.healthy && !(a.jwtExpHours === 0), status: st.status,
          cooldownRemainingMs: cdUntil > Date.now() ? cdUntil - Date.now() : st.cooldownRemainingMs,
          maskedKey: "JWT · " + uid.slice(-4), authType: "jwt", group: gName(a.groupId ?? null), _groupId: a.groupId ?? null,
          quota: rem !== null ? { remaining: rem, apiDisplayMessage: `${rem} 积分`, credits: [{ kind: "base", remain: rem, total: rem }] } : {},
          expiresAt: a.expiresAt || null,
        };
      });
    }
    if (family === "qoder") {
      const [accRes, gw, creditsRes] = await Promise.all([
        eng("GET", "/api/qoder/accounts", { query: { scope } }),
        engSafe("GET", "/api/qoder/gateway/status", { query: { scope } }),
        engSafe("GET", "/api/qoder/credits", { query: { scope } }),
      ]);
      const list = Array.isArray(accRes.accounts) ? accRes.accounts : (Array.isArray(accRes) ? accRes : []);
      const pool = gw.ok && Array.isArray(gw.data?.accounts) ? gw.data.accounts : [];
      const cArr = creditsRes.ok ? (Array.isArray(creditsRes.data?.accounts) ? creditsRes.data.accounts : (Array.isArray(creditsRes.data) ? creditsRes.data : [])) : [];
      return list.map((a, i) => {
        const uid = String(a.uid || a.id || i);
        const pr = pool.find((p) => String(p.uid || p.userId) === uid) || null;
        const st = mapPoolStatus(pr, a, "qoder");
        const cr = cArr.find((c) => String(c.uid || c.userId || c.accountId) === uid) || null;
        const rem = cr?.remaining ?? cr?.credits ?? pr?.credits;
        return {
          slotId: uid, _uid: uid, label: String(a.remark || a.nickname || a.name || uid),
          enabled: st.enabled, healthy: st.healthy && a.hasCredential !== false && !a.domainMismatch, status: a.domainMismatch ? "error" : st.status,
          cooldownRemainingMs: st.cooldownRemainingMs, maskedKey: a.accessTokenMasked || "PAT · " + uid.slice(-4), authType: "pat",
          group: a.group ?? null, quota: rem != null ? { remaining: num(rem), apiDisplayMessage: `${rem} 积分`, credits: [{ kind: "base", remain: num(rem), total: num(rem) }] } : {},
          credentialSummary: a.credentialSummary || "",
        };
      });
    }
    // external provider（豆包 / Loomy / 小浣熊）
    const [accRes, gw] = await Promise.all([
      eng("GET", "/api/external-credits/accounts/provider", { query: { provider: extProvider } }),
      engSafe("GET", "/api/external-gateway/status", { query: { provider: extProvider } }),
    ]);
    if (gw.ok && gw.data?.apiKey) extApiKeyCache = { at: Date.now(), key: String(gw.data.apiKey) };
    const list = Array.isArray(accRes.accounts) ? accRes.accounts : (Array.isArray(accRes) ? accRes : []);
    return list.map((a, i) => {
      const rem = num(a.remaining, 0), unit = a.unit || (extProvider === "doubao" ? "额度" : "积分");
      return {
        slotId: String(a.id || i), _id: String(a.id || i), label: String(a.name || a.id || i),
        enabled: true, healthy: !a.error, status: a.error ? "error" : "ok",
        maskedKey: `${extProvider} · ${String(a.id).slice(-4)}`, authType: "cookie",
        group: null, errorMessage: a.error || "",
        quota: { remaining: rem, dailyRemaining: a.dailyRemaining ?? null, unit, apiDisplayMessage: `${rem} ${unit}`, credits: [{ kind: "base", remain: rem, total: rem }] },
      };
    });
  }

  // ---------- 账号写入（全部真实调引擎） ----------
  async function setAccountGroupReal(acc, groupName) {
    if (family === "wb") { await eng("POST", "/api/account/group", { body: { region, accountId: acc._accountId || acc.slotId, group: groupName || null } }); return; }
    if (family === "qoder") { await eng("POST", "/api/qoder/accounts/group", { body: { scope, uid: acc._uid || acc.slotId, group: groupName || null } }); return; }
    if (family === "trae") {
      const ov = await eng("GET", "/api/trae/accounts", { query: { variant } });
      const groups = Array.isArray(ov.groups) ? ov.groups : [];
      let gid = groupName == null || groupName === "" ? null : String(groupName);
      if (gid !== null && !groups.some((g) => String(g.id ?? g.groupId) === gid)) {
        const found = groups.find((g) => g.name === groupName);
        if (found) gid = String(found.id ?? found.groupId);
        else {
          const cr = await eng("POST", "/api/trae/groups", { body: { action: "create", params: { name: groupName }, variant } });
          gid = String(cr.id);
        }
      }
      await eng("POST", "/api/trae/groups", { body: { action: "move", params: { userId: acc._userId || acc.slotId, groupId: gid }, variant } });
      return;
    }
    throw Object.assign(new Error("外部网关账号不支持分组"), { status: 400 });
  }

  async function setAccountEnabledReal(acc, enabled) {
    if (family === "wb") { await eng("POST", "/api/gateway/pool/exclusions", { body: { uid: acc._uid || acc.slotId, excluded: !enabled, note: enabled ? "" : "统一控制台停用", region } }); return; }
    if (family === "trae") { await eng("POST", "/api/trae/gateway/pool/exclusions", { body: { uid: acc._uid || acc.slotId, excluded: !enabled, note: enabled ? "" : "统一控制台停用", variant } }); return; }
    if (family === "qoder") { await eng("POST", "/api/qoder/gateway/pool/exclusions", { body: { uid: acc._uid || acc.slotId, excluded: !enabled, note: enabled ? "" : "统一控制台停用", scope } }); return; }
    throw Object.assign(new Error("外部额度账号不支持单独启停开关（可删除移出号池）"), { status: 400, type: "not_supported" });
  }

  async function setAccountProxyReal() {
    throw Object.assign(new Error("buddy-switch 引擎网关配置不支持按账号设置代理 URL（全局仅支持跟随系统代理开关 upstream_via_proxy）；如需代理订阅一键分配，请使用支持账号代理的后端或开启全局系统代理"), { status: 501, type: "not_supported" });
  }

  // ---------- 网关密钥（真实引擎 Key 台账） ----------
  function keyBase() {
    return family === "trae" ? "/api/trae/gateway/keys" : family === "qoder" ? "/api/qoder/gateway/keys" : "/api/gateway/keys";
  }

  function keyToView(r) {
    const limited = r.quotaMode === "limited" || r.quota_mode === "limited";
    const quotaLimit = num(r.quotaLimit ?? r.quota_limit, 0);
    return {
      id: String(r.id), name: String(r.name || "密钥"),
      maskedToken: r.prefix && r.suffix ? `${r.prefix}…${r.suffix}` : (r.maskedKey || (r.key ? String(r.key) : "****")),
      enabled: r.revoked !== true && r.enabled !== false, allowAllModels: true, allowedModels: [],
      accountGroup: (Array.isArray(r.scopeGroups) && r.scopeGroups.length === 1 && (r.scopeMode === "selected" || r.scope_mode === "selected")) ? r.scopeGroups[0] : null,
      scopeGroups: Array.isArray(r.scopeGroups) ? r.scopeGroups : [],
      scopeAccounts: Array.isArray(r.scopeAccounts) ? r.scopeAccounts : [],
      quotaUnit: r.quotaUnit || "token", quotaPeriod: r.quotaPeriod || "none", quotaLimit,
      maxRequests: limited ? quotaLimit : null, maxConcurrent: null, perIpMaxConcurrent: null,
      expiresAt: null, isExpired: false,       createdAt: r.createdAt || r.created_at || isoNow(), source: "buddy-switch",
    };
  }

  async function fetchKeysRaw() {
    const r = await eng("GET", keyBase());
    const all = Array.isArray(r.keys) ? r.keys : (Array.isArray(r.data?.keys) ? r.data.keys : (Array.isArray(r.data) ? r.data : (Array.isArray(r) ? r : [])));
    // WB 主网关 Key 台账跨 cn/global，按 region 过滤到当前作用域（Trae/Qoder 按 variant/region 字段存在则过滤）
    return all.filter((k) => {
      if (family === "wb" && k.region && String(k.region) !== region) return false;
      if (family === "trae" && k.variant && String(k.variant) !== variant) return false;
      if (family === "qoder") {
        if (k.region && String(k.region) !== region) return false;
        if (k.scope && String(k.scope) !== scope) return false;
      }
      return true;
    });
  }

  async function ensurePlaygroundCredential() {
    if (family === "ext") {
      await refreshExtKey();
      return { baseUrl: await gatewayBaseUrl(), token: extApiKeyCache.key };
    }
    if (playgroundKeyCache.token && playgroundKeyCache.id) return { baseUrl: await gatewayBaseUrl(), token: playgroundKeyCache.token };
    // 查找是否已有同名的已保存明文测试 Key
    const raw = await fetchKeysRaw();
    const exist = raw.find((k) => k.name === playgroundKeyCache.name && !k.revoked && k.plaintext);
    if (exist && exist.plaintext) {
      playgroundKeyCache.id = exist.id; playgroundKeyCache.token = exist.plaintext;
      return { baseUrl: await gatewayBaseUrl(), token: exist.plaintext };
    }
    // 真实创建一把专用在线测试 Key 并保存明文到引擎台账，保证后续在线测试与 reveal 可用
    const body = family === "wb" ? { name: playgroundKeyCache.name, region } : family === "trae" ? { name: playgroundKeyCache.name, variant } : { name: playgroundKeyCache.name, scope };
    const j = await eng("POST", keyBase(), { body });
    const rawKey = typeof j.key === "string" ? j.key : (j.plaintext || j.apiKey || j.key?.key || "");
    const rec = j.record || j.data || (typeof j.key === "object" ? j.key : {}) || {};
    const id = String(rec.id || j.id || "");
    if (!rawKey) throw new Error("引擎创建测试密钥未返回明文");
    if (id) {
      await engSafe("POST", keyBase() + "/plaintext", { body: { id, plaintext: rawKey } });
      playgroundKeyCache.id = id; playgroundKeyCache.token = rawKey;
    }
    return { baseUrl: await gatewayBaseUrl(), token: rawKey };
  }

  function EXT_PORT() { return extProvider === "doubao" ? 57896 : extProvider === "loomy" ? 57897 : 57898; }

  async function gatewayBaseUrl() {
    if (family === "ext") {
      const st = await engSafe("GET", "/api/external-gateway/status", { query: { provider: extProvider } });
      return String(st.data?.baseUrl || `http://127.0.0.1:${EXT_PORT()}`).replace(/\/+$/, "");
    }
    if (family === "wb") {
      const st = await engSafe("GET", "/api/gateway/status");
      if (st.ok && st.data?.base_url) return String(st.data.base_url).replace(/\/+$/, "");
      if (st.ok && st.data?.port) return `http://127.0.0.1:${st.data.port}`;
      const cfg = await eng("GET", "/api/gateway/config");
      return `http://127.0.0.1:${cfg.port || 57891}`;
    }
    if (family === "trae") {
      const st = await engSafe("GET", "/api/trae/gateway/status", { query: { variant } });
      if (st.ok && (st.data?.base_url || st.data?.baseUrl)) return String(st.data.base_url || st.data.baseUrl).replace(/\/+$/, "");
      const cfg = await eng("GET", "/api/trae/gateway/config");
      return `http://127.0.0.1:${cfg.port || 12123}`;
    }
    const st = await engSafe("GET", "/api/qoder/gateway/status", { query: { scope } });
    if (st.ok && st.data?.port) return `http://127.0.0.1:${st.data.port}`;
    const cfg = await eng("GET", "/api/qoder/gateway/config", { query: { scope } });
    return `http://127.0.0.1:${cfg.port || 12125}`;
  }

  // ---------- 模型目录与启停（disabled-models 存储是引擎真实硬拦截源） ----------
  async function getDisabledIds() {
    const r = await eng("GET", "/api/gateway/disabled-models", { query: { scope } });
    return new Set((r.ids || r.models || []).map(String));
  }

  async function getModelsInternal() {
    if (family === "ext") {
      // 外部网关模型从真实外部网关 /v1/models 拉取（经引擎代理管理接口 models_snapshot）
      try {
        const r = await eng("GET", "/api/external-gateway/models", { query: { provider: extProvider } });
        const raw = Array.isArray(r.data) ? r.data : (Array.isArray(r.models) ? r.models : (Array.isArray(r) ? r : []));
        const list = raw.map((m) => normalizeModel({ ...m, id: m.id || m.name, displayName: m.display_name || m.name || m.id, pool: extProvider }));
        return { models: list, disabledModels: [] };
      } catch (e) {
        if (String(e.message).includes("未运行")) return { models: [], disabledModels: [], note: e.message };
        throw e;
      }
    }
    const pathM = family === "wb" ? "/api/gateway/models" : family === "trae" ? "/api/trae/gateway/models" : "/api/qoder/gateway/models";
    const q = family === "wb" ? { region } : family === "trae" ? { variant } : { scope };
    const r = await eng("GET", pathM, { query: q });
    // 引擎 disabled_models 是进程内唯一、按 scope（wb-cn/trae-cn/qoder-cn）分键的共享存储，三平台都真实生效
    const disabled = await getDisabledIds();
    const raw = Array.isArray(r.models) ? r.models : (Array.isArray(r.data) ? r.data : []);
    const list = raw.map((m) => {
      const id = String(m.id || m.slug || m.name || "");
      const nm = normalizeModel({
        ...m, id, displayName: m.displayName || m.name || m.title || id, pool: scope,
        credits: m.credits || m.credits_rate_str || undefined, contextWindow: m.contextWindow || m.context_window, maxOutput: (m.maxOutput ?? m.max_tokens) !== undefined && (m.maxOutput ?? m.max_tokens) !== null && (m.maxOutput ?? m.max_tokens) !== '' ? String(m.maxOutput ?? m.max_tokens) : '',
        efforts: m.efforts || m.reasoning_efforts, defaultEffort: String(m.defaultEffort || m.default_effort || ''),
      });
      const enabled = !disabled.has(id) && m.enabled !== false && m.disabled !== true;
      return { ...nm, enabled };
    });
    const disabledModels = [...new Set([...disabled, ...list.filter((m) => !m.enabled).map((m) => m.id)])];
    return { models: list, disabledModels };
  }

  // ---------- 设置（桥接真实 GatewayConfig / strategy） ----------
  function strategyKindToLb(kind) {
    if (kind === "max_credits") return "quota-first";
    if (kind === "random") return "round-robin";
    if (kind === "sequential") return "least-busy";
    return "quota-aware";
  }
  function lbToStrategy(lb) {
    if (lb === "quota-first" || lb === "credits") return { kind: "max_credits" };
    if (lb === "round-robin" || lb === "lru") return { kind: "random" };
    if (lb === "least-busy") return { kind: "sequential" };
    return { kind: "max_credits" }; // quota-aware 在 buddy-switch 池里对应池治理择优（保持 max_credits 或池策略）
  }

  async function readEngineConfig() {
    if (family === "wb") return eng("GET", "/api/gateway/config");
    if (family === "trae") return eng("GET", "/api/trae/gateway/config");
    if (family === "qoder") return eng("GET", "/api/qoder/gateway/config", { query: { scope } });
    return eng("GET", "/api/external-gateway/status", { query: { provider: extProvider } });
  }
  function configSavePath() {
    return family === "wb" ? "/api/gateway/config" : family === "trae" ? "/api/trae/gateway/config" : "/api/qoder/gateway/config";
  }

  async function getSettingsReal() {
    const c = await readEngineConfig();
    let lb = "quota-first";
    if (family === "wb") {
      const sr = await engSafe("GET", "/api/gateway/strategy", { query: { region } });
      const kind = sr.data?.[region]?.strategy?.kind || sr.data?.strategy?.kind;
      if (kind) lb = strategyKindToLb(kind);
    }
    const pool = c.pool && typeof c.pool === "object" ? c.pool : {};
    return {
      lbStrategy: lb,
      maxInflightPerSlot: num(c.max_in_flight_per_account ?? pool.max_in_flight ?? c.max_in_flight, 3),
      egressProxyMode: c.upstream_via_proxy ? "system" : "manual",
      egressProxyUrl: "", // 引擎跟随系统环境代理（upstream_via_proxy=true）
      sessionAffinityEnabled: c.sticky_enabled !== false,
      _engineConfig: { enabled: c.enabled, port: c.port, upstream_via_proxy: c.upstream_via_proxy },
    };
  }

  // ---------- 计划任务（真实 /api/schedule/config 与 /api/schedule/run） ----------
  function schedConfigToTasks(sc) {
    const tasks = [];
    const keys = new Set();
    for (const k of Object.keys(sc || {})) if (k.endsWith("_enabled")) keys.add(k.slice(0, -8));
    for (const key of [...keys].sort()) {
      tasks.push({
        key, label: TASK_LABELS[key] || key, enabled: sc[`${key}_enabled`] !== false,
        times: Array.isArray(sc[`${key}_times`]) ? sc[`${key}_times`].map(String) : [],
        jitter_minutes: num(sc[`${key}_jitter_minutes`], 0),
        default_times: TASK_DEFAULT_TIMES[key] || Array.isArray(sc[`${key}_times`]) ? (sc[`${key}_times`] || []).map(String) : [],
        ran_today: false, pending: false, skipped: false, last_ok: null, last_result: "",
      });
    }
    return { tasks, scheduler: { enabled: true, running: true, last_tick: "", last_error: "" } };
  }
  const TASK_DEFAULT_TIMES = {
    checkin: ["00:10", "05:10", "10:10", "15:10", "20:10"], keepalive: ["22:00"], activity: ["10:00"],
    cat: ["01:00"], travel: ["09:00", "21:00"], qoder_checkin: ["10:05", "21:00"], qoder_keepalive: ["22:00"],
    trae_checkin: ["09:00", "21:00"], trae_jwt_refresh: ["09:00", "21:00"],
  };

  const capabilities = {
    accountsWrite: family !== "ext" || true, keysOwnedByAdapter: true, localImport: family !== "ext" || extProvider !== "raccoon",
    oauth: family === "wb" || family === "trae" || family === "qoder" || extProvider === "raccoon",
    cloudAgents: false, cloudSessions: false, chatAgents: false,
    proxyAssign: false, tasksSchedule: true, playground: true, settingsLocal: false, prompts: false, selfUpdate: false,
    modelSync: true, keyModelWhitelist: false, keyExpiresAt: false,
  };

  async function recheckReal(acc) {
    if (family === "wb") {
      const r = await eng("POST", "/api/gateway/pool/revive", { body: { uid: acc._uid || acc.slotId } });
      const rt = await engSafe("POST", "/api/refresh-token", { body: { accountId: acc._accountId || acc.slotId, region } });
      return { revive: r, refreshOk: rt.ok };
    }
    if (family === "trae") {
      await eng("POST", "/api/trae/cooldown/clear", { body: { userId: acc._userId || acc.slotId, variant } });
      const rt = await engSafe("POST", "/api/trae/refresh-jwt", { body: { userId: acc._userId || acc.slotId, variant } });
      return { cooldownCleared: true, refreshOk: rt.ok };
    }
    if (family === "qoder") {
      return await eng("POST", "/api/qoder/accounts/refresh", { body: { uid: acc._uid || acc.slotId, scope } });
    }
    return await eng("POST", "/api/external-credits/refresh/provider", { body: { provider: extProvider } });
  }

  const adapter = {
    kind: "buddy-switch",
    capabilities,
    scope, region, family, upstream: UPSTREAM,
    gatewayBaseUrl,
    settingsSchema: {
      hideProjectGroups: true, // 设置页由出口代理 + 客户端契约(其他窗口) + 通用字段承担，隐藏 WorkBuddy 专属开关
    },

    async getQuota({ query } = {}) {
      const all = await getAccountsInternal();
      return { allAccounts: all, lbStrategy: (await getSettingsReal().catch(() => ({ lbStrategy: "quota-aware" }))).lbStrategy };
    },
    async refreshQuotas() {
      if (family === "wb") {
        const list = await getAccountsInternal();
        const rs = await mapLimit(list.slice(0, 12), 3, (a) => engSafe("POST", "/api/refresh-token", { body: { accountId: a.slotId, region } }));
        return { refreshed: rs.filter((r) => r.ok).length };
      }
      if (family === "trae") {
        const list = await getAccountsInternal();
        const rs = await mapLimit(list.slice(0, 20), 3, (a) => engSafe("POST", "/api/trae/credits/refresh", { body: { userId: a.slotId, variant } }));
        return { refreshed: rs.filter((r) => r.ok).length };
      }
      if (family === "qoder") {
        await engSafe("POST", "/api/qoder/accounts/refresh", { body: { scope } });
        return { refreshed: 1 };
      }
      await eng("POST", "/api/external-credits/refresh/provider", { body: { provider: extProvider } });
      return { refreshed: 1 };
    },

    async createAccount({ body }) {
      const b = body || {};
      const text = String(b.apiKey || b.text || b.token || "").trim();
      if (!text) return err(400, "凭证内容（apiKey / Token / JSON）不能为空", "invalid_request");
      if (family === "wb") {
        if (text.startsWith("{") || text.startsWith("[")) {
          const r = await eng("POST", "/api/accounts/import", { body: { scope, fileText: text, indexes: [] } });
          return ok({ ok: true, importedResult: r });
        }
        const r = await eng("POST", "/api/accounts/paste-credential", { body: { scope, text } });
        return ok({ ok: true, slot: r.account });
      }
      if (family === "trae") {
        if (text.startsWith("{") || text.startsWith("[")) {
          const r = await eng("POST", "/api/trae/accounts/import", { body: { fileText: text, indexes: [], variant } });
          return ok({ ok: true, importedResult: r });
        }
        const r = await eng("POST", "/api/trae/accounts/add", { body: { name: String(b.label || ""), jwt: text, variant, groupId: b.group || null } });
        return ok({ ok: true, importedResult: r });
      }
      if (family === "qoder") {
        if (text.startsWith("{") || text.startsWith("[")) {
          const r = await eng("POST", "/api/accounts/import", { body: { scope, fileText: text, indexes: [] } });
          return ok({ ok: true, importedResult: r });
        }
        const r = await eng("POST", "/api/qoder/accounts/import-pat", { body: { pat: text, nickname: b.label || undefined, scope } });
        return ok({ ok: true, importedResult: r });
      }
      const r = await eng("POST", "/api/external-credits/accounts/add", { body: { provider: extProvider, name: String(b.label || b.name || ""), credential: text, refreshCredential: b.refreshToken || undefined } });
      return ok({ ok: true, importedResult: r });
    },

    async updateAccount(slotId, { body }) {
      const b = body || {};
      const all = await getAccountsInternal();
      const acc = all.find((a) => a.slotId === slotId || a._uid === slotId || a._accountId === slotId);
      if (!acc) return err(404, `账号不存在: ${slotId}`, "not_found");
      if ("enabled" in b) await setAccountEnabledReal(acc, !!b.enabled);
      if ("label" in b) {
        const remark = String(b.label || "").trim();
        if (family === "wb") await eng("POST", "/api/accounts/remark", { body: { scope, accountId: acc._accountId || acc.slotId, remark } });
        else if (family === "trae") await eng("POST", "/api/trae/accounts/remark", { body: { userId: acc._userId || acc.slotId, remark, variant } });
        else if (family === "qoder") await eng("POST", "/api/qoder/accounts/remark", { body: { uid: acc._uid || acc.slotId, remark, scope } });
        else return err(400, "外部额度账号不支持修改备注（删除后重新添加可指定名称）", "not_supported");
      }
      if ("group" in b) await setAccountGroupReal(acc, b.group);
      if ("proxyUrl" in b && String(b.proxyUrl || "").trim()) await setAccountProxyReal();
      if (b.clearCooldown === true) await recheckReal(acc);
      return ok({ ok: true });
    },

    async deleteAccount(slotId) {
      const all = await getAccountsInternal();
      const acc = all.find((a) => a.slotId === slotId || a._uid === slotId);
      if (!acc) return err(404, `账号不存在: ${slotId}`, "not_found");
      if (family === "wb") await eng("POST", "/api/accounts/delete", { body: { scope, accountId: acc._accountId || acc.slotId, deleteProfile: false } });
      else if (family === "trae") await eng("POST", "/api/trae/accounts/delete", { body: { userId: acc._userId || acc.slotId, variant, deleteProfile: false } });
      else if (family === "qoder") await eng("POST", "/api/qoder/accounts/delete", { body: { uid: acc._uid || acc.slotId, scope } });
      else await eng("POST", "/api/external-credits/accounts/provider/remove", { body: { provider: extProvider, accountId: acc._id || acc.slotId } });
      return ok({ ok: true });
    },

    async batchAccounts({ body }) {
      const b = body || {}, action = String(b.action || "");
      const ids = new Set((b.slotIds || []).map(String));
      const all = await getAccountsInternal();
      const targets = all.filter((a) => ids.has(a.slotId));
      let okCount = 0, failedCount = 0, affected = 0, changed = 0;
      const reports = [];
      for (const acc of targets) {
        try {
          if (action === "delete") await adapter.deleteAccount(acc.slotId);
          else if (action === "enable" || action === "disable") await setAccountEnabledReal(acc, action === "enable");
          else if (action === "recheck") await recheckReal(acc);
          else if (action === "set-group") await setAccountGroupReal(acc, b.group);
          else if (action === "set-proxy") await setAccountProxyReal();
          else throw new Error(`不支持批量动作 ${action}`);
          okCount++; affected++; changed++;
          reports.push({ slotId: acc.slotId, ok: true });
        } catch (e) {
          failedCount++; affected++;
          reports.push({ slotId: acc.slotId, ok: false, status: e.status || 500, message: e.message });
        }
      }
      if (!["delete", "enable", "disable", "recheck", "set-group", "set-proxy"].includes(action)) return err(400, `未知批量动作: ${action}`, "invalid_action");
      return ok({ ok: failedCount === 0, action, affected, changed, okCount, failedCount, reports });
    },

    async recheckAccount(slotId) {
      const all = await getAccountsInternal();
      const acc = all.find((a) => a.slotId === slotId || a._uid === slotId);
      if (!acc) return err(404, "账号不存在", "not_found");
      try {
        const r = await recheckReal(acc);
        return ok({ ok: true, recovered: true, report: r });
      } catch (e) {
        return err(e.status || 502, `重测失败：${e.message}`, "recheck_failed");
      }
    },

    async exportAccounts({ body }) {
      const ids = (body?.slotIds || []).map(String);
      if (family === "ext") {
        const r = await eng("POST", "/api/external-credits/accounts/export", { body: { provider: extProvider, accountIds: ids } });
        return ok({ ok: true, exportedAt: isoNow(), version: 1, exported_data: r.accounts || r.data || r, credentials: r.credentials || [], account_count: (r.accounts || []).length });
      }
      if (family === "trae") {
        const r = await eng("POST", "/api/trae/accounts/export", { body: { userIds: ids, variant } });
        const arr = r.accounts || r.exported_data || r.data || r;
        return ok({ ok: true, exportedAt: isoNow(), version: 1, exported_data: Array.isArray(arr) ? arr : [arr], credentials: [], account_count: Array.isArray(arr) ? arr.length : 1 });
      }
      const r = await eng("POST", "/api/accounts/export", { body: { scope, accountIds: ids } });
      const arr = r.accounts || r.exported_data || r.data || [];
      return ok({ ok: true, exportedAt: isoNow(), version: 1, exported_data: Array.isArray(arr) ? arr : [arr], credentials: [], account_count: Array.isArray(arr) ? arr.length : 1 });
    },

    async importAccounts({ body }) {
      const text = typeof body === "string" ? body : JSON.stringify(body ?? {});
      if (family === "ext") {
        const r = await eng("POST", "/api/external-credits/accounts/import", { body: { fileText: text, indices: [] } });
        return ok({ ok: true, imported: num(r.imported, 0), added: num(r.imported, 0), updated: 0, skipped: num(r.skipped, 0), errors: [], raw: r });
      }
      const r = await eng("POST", family === "trae" ? "/api/trae/accounts/import" : "/api/accounts/import", { body: family === "trae" ? { fileText: text, indexes: [], variant } : { scope, fileText: text, indexes: [] } });
      const added = num(r.imported ?? r.added ?? r.count, 0), skipped = num(r.skipped, 0), updated = num(r.overwritten ?? r.updated, 0);
      return ok({ ok: added + updated > 0 || skipped === 0, imported: added + updated, added, updated, skipped, errors: [], raw: r });
    },

    async localImportPreview() {
      try {
        if (family === "qoder") {
          const r = await eng("GET", "/api/qoder/local-sources", { query: { scope } });
          const sources = Array.isArray(r.sources) ? r.sources : [];
          const accounts = sources.map((s, i) => {
            const found = !["missing", "expired", "error"].includes(String(s.state || "ok").toLowerCase());
            return { id: s.path || s.kind || `src_${i}`, label: s.label || s.kind || `来源${i + 1}`, name: s.label || s.kind, email: "", path: s.path, state: s.state, alreadyExists: false, sessionExpired: !found, detail: s.detail || "" };
          });
          return ok({ ok: true, supported: true, source: "qoder-local", accounts: accounts.map((a) => ({ ...a, accessTokenValid: !a.sessionExpired, existingEnabled: null })), errors: [] });
        }
        if (family === "wb" || family === "trae" || (family === "ext" && extProvider !== "raccoon")) {
          return ok({ ok: true, supported: true, source: family, accounts: [{ id: "current_local_session", label: "本机客户端当前登录态（确认后由引擎真实读取并导入）", name: "本机客户端当前登录态", email: "", alreadyExists: false, sessionExpired: false, accessTokenValid: true, existingEnabled: null }], errors: [] });
        }
        return ok({ ok: true, supported: false, source: family, accounts: [], errors: [] });
      } catch (e) {
        return ok({ ok: true, supported: true, source: family, accounts: [], errors: [{ message: e.message }] });
      }
    },

    async localImport() {
      if (family === "wb" || family === "trae") {
        const r = await eng("POST", "/api/accounts/import-local", { body: { scope } });
        return ok({ ok: true, added: r.account ? 1 : num(r.imported ?? r.added, 1), updated: 0, failed: 0, raw: r });
      }
      if (family === "qoder") {
        const r = await eng("POST", "/api/qoder/accounts/import-local", { body: { scope } });
        const added = num(r.imported ?? r.added ?? (r.account ? 1 : 0), 0);
        return ok({ ok: true, added, updated: num(r.updated, 0), failed: num(r.failed ?? r.skipped, 0), raw: r });
      }
      if (family === "ext" && extProvider === "loomy") {
        const r = await eng("POST", "/api/external-credits/loomy/import", { body: {} });
        const added = num(r.imported ?? r.added, 0);
        return ok({ ok: added > 0 || r.ok === true, added, updated: 0, failed: num(r.failed, 0), raw: r });
      }
      if (family === "ext" && extProvider === "doubao") {
        const r = await eng("POST", "/api/external-credits/doubao/import", { body: {} });
        const added = num(r.imported ?? r.added, 0);
        return ok({ ok: added > 0 || r.ok === true, added, updated: 0, failed: num(r.failed, 0), raw: r });
      }
      return err(501, "该平台不支持本机直接导入", "not_supported");
    },

    // 分组：Trae 直接映射引擎分组实体；WB/Qoder 为账号 group 字段，改名/删除真实批量写回账号
    async listGroupNames() {
      const extra = ctx.store.readJSON("group-labels.json", []) || [];
      if (family === "trae") {
        const ov = await eng("GET", "/api/trae/accounts", { query: { variant } });
        return [...new Set([...(Array.isArray(ov.groups) ? ov.groups : []).map((g) => g.name).filter(Boolean), ...extra])];
      }
      if (family === "ext") return extra;
      const all = await getAccountsInternal();
      return [...new Set([...all.map((a) => a.group).filter(Boolean), ...extra])];
    },
    async createGroup(name) {
      if (family === "trae") { await eng("POST", "/api/trae/groups", { body: { action: "create", params: { name }, variant } }); return ok({ ok: true, name }); }
      if (family === "ext") return err(400, "外部网关账号不支持分组", "not_supported");
      // WB/Qoder 分组随账号存在：创建一个空分组登记在引擎分组名集合？引擎无空组实体，如实告知或允许命名组标签
      const names = await adapter.listGroupNames();
      if (!names.includes(name)) {
        // 在本地分组名登记表记录名字（不含任何账号状态，组内账号变更全部写引擎）
        ctx.store.writeJSON("group-labels.json", [...new Set([...(ctx.store.readJSON("group-labels.json", []) || []), name])]);
      }
      return ok({ ok: true, name });
    },
    async renameGroup(oldName, newName) {
      if (family === "trae") {
        const ov = await eng("GET", "/api/trae/accounts", { query: { variant } });
        const g = (ov.groups || []).find((x) => x.name === oldName || String(x.id) === oldName);
        if (!g) return err(404, `分组不存在: ${oldName}`, "not_found");
        await eng("POST", "/api/trae/groups", { body: { action: "update", params: { id: String(g.id ?? g.groupId), name: newName }, variant } });
        return ok({ ok: true, oldName, newName });
      }
      if (family === "ext") return err(400, "外部网关账号不支持分组", "not_supported");
      const all = await getAccountsInternal();
      const targets = all.filter((a) => a.group === oldName);
      for (const a of targets) await setAccountGroupReal(a, newName);
      const labels = (ctx.store.readJSON("group-labels.json", []) || []).map((x) => x === oldName ? newName : x);
      ctx.store.writeJSON("group-labels.json", [...new Set(labels)]);
      return ok({ ok: true, oldName, newName, updatedAccounts: targets.length });
    },
    async deleteGroup(name) {
      if (family === "trae") {
        const ov = await eng("GET", "/api/trae/accounts", { query: { variant } });
        const g = (ov.groups || []).find((x) => x.name === name || String(x.id) === name);
        if (!g) return err(404, `分组不存在: ${name}`, "not_found");
        await eng("POST", "/api/trae/groups", { body: { action: "delete", params: { id: String(g.id ?? g.groupId) }, variant } });
        return ok({ ok: true });
      }
      if (family === "ext") return err(400, "外部网关账号不支持分组", "not_supported");
      const all = await getAccountsInternal();
      const targets = all.filter((a) => a.group === name);
      for (const a of targets) await setAccountGroupReal(a, null);
      ctx.store.writeJSON("group-labels.json", (ctx.store.readJSON("group-labels.json", []) || []).filter((x) => x !== name));
      return ok({ ok: true, clearedAccounts: targets.length });
    },

    // 模型
    async getModels() { return getModelsInternal(); },

    async batchModels({ body }) {
      const b = body || {};
      const action = String(b.action || "");
      const eff = await getModelsInternal();
      if (family === "ext") return err(501, "buddy-switch 外部额度网关（豆包/Loomy/小浣熊）不支持单独禁用单个模型", "not_supported");
      const allIds = [...new Set([...eff.models.map((m) => m.id), ...(Array.isArray(b.allCatalogIds) ? b.allCatalogIds.map(String) : [])])];
      const selected = new Set(Array.isArray(b.models) ? b.models.map(String) : []);
      const disabled = new Set(eff.disabledModels);
      if (action === "enable") for (const id of selected) disabled.delete(id);
      else if (action === "disable") for (const id of selected) disabled.add(id);
      else if (action === "enable_all") disabled.clear();
      else if (action === "set_only_enabled") for (const id of allIds) { if (selected.has(id)) disabled.delete(id); else disabled.add(id); }
      else return err(400, `action 仅支持 enable/disable/enable_all/set_only_enabled`, "invalid_action");

      const changes = [];
      for (const id of allIds) {
        const wantDisabled = disabled.has(id);
        const curDisabled = eff.disabledModels.includes(id);
        if (wantDisabled !== curDisabled || selected.has(id)) changes.push([id, wantDisabled]);
      }
      await mapLimit(changes, 6, async ([id, d]) => {
        await eng("POST", "/api/gateway/disabled-models", { body: { scope, modelId: id, disabled: d } });
      });
      return ok({ ok: true, changed: changes.length });
    },

    async syncModels() {
      if (family === "ext") {
        const r = await eng("GET", "/api/external-gateway/models", { query: { provider: extProvider } });
        return ok({ ok: true, synced: Array.isArray(r.data) ? r.data.length : 0 });
      }
      if (family === "wb") { const r = await eng("POST", "/api/gateway/models/refresh", { body: { region } }); return ok({ ok: true, raw: r }); }
      if (family === "qoder") { const r = await eng("GET", "/api/qoder/gateway/models", { query: { scope, refresh: "1" } }); return ok({ ok: true, raw: r }); }
      const r = await eng("POST", "/api/trae/gateway/client-models/refresh", { body: { variant } });
      return ok({ ok: true, raw: r });
    },

    // 网关密钥：wb/trae/qoder 落在引擎真实 Key 台账；外部网关（豆包/Loomy/小浣熊）只有单一固定网关 Key，绝不误调 WB Key 台账
    async listClientKeys() {
      if (family === "ext") {
        await refreshExtKey();
        const st = await engSafe("GET", "/api/external-gateway/status", { query: { provider: extProvider } });
        return [{
          id: "extgw_" + extProvider, name: `${extProvider.toUpperCase()} 外部网关固定访问密钥`,
          maskedToken: extApiKeyCache.key ? maskToken(extApiKeyCache.key) : "****",
          enabled: st.ok ? st.data.running !== false : true, allowAllModels: true, allowedModels: [],
          accountGroup: null, maxRequests: null, maxConcurrent: null, expiresAt: null,
          createdAt: isoNow(), source: "buddy-switch-external",
        }];
      }
      const raw = await fetchKeysRaw();
      return raw.map(keyToView);
    },

    async createClientKey({ body }) {
      if (family === "ext") return err(501, `${extProvider} 外部网关使用单一固定网关 Key，不支持多 Key 新建；可在号池添加多个上游账号并开启网关自动轮换`, "not_supported");
      const b = body || {};
      if ((b.allowAllModels === false && Array.isArray(b.allowedModels) && b.allowedModels.length) || b.expiresAt) {
        return err(400, "buddy-switch 引擎密钥不支持单 Key 模型白名单或有效期字段（支持启停、额度限额、账号/分组范围）；可在「模型」页管理全局模型启停", "not_supported_key_field");
      }
      const customKey = b.customToken ? String(b.customToken).trim() : undefined;
      const req = family === "wb" ? { name: String(b.name || "密钥"), region } : family === "trae" ? { name: String(b.name || "密钥"), variant } : { name: String(b.name || "密钥"), scope };
      if (customKey) req.customKey = customKey;
      if (b.accountGroup) { req.scopeMode = "selected"; req.scopeGroups = [String(b.accountGroup)]; }
      const j = await eng("POST", keyBase(), { body: req });
      const rawKey = typeof j.key === "string" ? j.key : (j.plaintext || j.apiKey || j.key?.key || "");
      const rec = j.record || j.data || (j.key && typeof j.key === "object" ? j.key : {}) || {};
      const id = String(rec.id || j.id || "");
      // 开启 b.savePlaintext !== false：默认写入引擎自带「保存到本软件」明文台账，保证后续复制完整 Token 可用
      if (id && rawKey && b.savePlaintext !== false) {
        await engSafe("POST", keyBase() + "/plaintext", { body: { id, plaintext: rawKey } });
      }
      // 限额/策略（若创建时指定了 maxRequests）
      if (id && b.maxRequests != null) {
        await adapter.updateClientKey(id, { body: { maxRequests: Number(b.maxRequests) } });
      }
      const createdRec = id ? { ...rec, id } : {};
      return ok({ ok: true, key: { id, name: req.name, enabled: true, maskedToken: rawKey ? maskToken(rawKey) : "****" }, rawToken: rawKey, createdKeyId: id });
    },

    async updateClientKey(id, { body }) {
      if (family === "ext") return err(501, "外部网关固定 Key 不支持在此修改策略/启停（网关启动状态可在原生页控制）", "not_supported");
      const b = body || {};
      const rawList = await fetchKeysRaw();
      const rec = rawList.find((r) => String(r.id) === String(id));
      if (!rec) return err(404, "密钥不存在（或不在当前区域台账）", "not_found");

      if (b.allowAllModels === false && Array.isArray(b.allowedModels) && b.allowedModels.length) {
        return err(400, "buddy-switch 引擎密钥不支持单 Key 模型白名单", "not_supported_key_field");
      }
      if ("expiresAt" in b && b.expiresAt) {
        return err(400, "buddy-switch 引擎密钥不支持有效期字段", "not_supported_key_field");
      }
      if ("enabled" in b) {
        const want = !!b.enabled, cur = rec.revoked !== true;
        if (want !== cur) await eng("POST", keyBase() + (want ? "/restore" : "/revoke"), { body: { id: String(id) } });
      }
      const needPolicy = ["maxRequests", "accountGroup", "quotaLimit", "quotaUnit", "quotaPeriod"].some((k) => k in b);
      if (needPolicy) {
        const scopeMode = ("accountGroup" in b) ? (b.accountGroup ? "selected" : "all") : (rec.scopeMode || "all");
        const scopeGroups = "accountGroup" in b ? (b.accountGroup ? [String(b.accountGroup)] : []) : (rec.scopeGroups || []);
        const policy = {
          quotaMode: b.maxRequests != null || b.quotaLimit != null ? "limited" : (rec.quotaMode || "unlimited"),
          quotaLimit: b.maxRequests != null ? Number(b.maxRequests) : (b.quotaLimit != null ? Number(b.quotaLimit) : num(rec.quotaLimit, 0)),
          quotaUnit: b.quotaUnit || (b.maxRequests != null ? "request" : (rec.quotaUnit || "token")),
          quotaPeriod: b.quotaPeriod || rec.quotaPeriod || "none",
          scopeMode,
          scopeAccounts: rec.scopeAccounts || [],
          scopeGroups,
        };
        await eng("POST", keyBase() + "/policy", { body: { id: String(id), policy } });
      }
      return ok({ ok: true });
    },

    async deleteClientKey(id) {
      if (family === "ext") return err(501, "外部网关固定 Key 不可删除", "not_supported");
      try {
        await eng("POST", keyBase() + "/delete", { body: { id: String(id) } });
      } catch (e) {
        // 部分产品线要求先吊销才能物理删除
        if (e.status === 400) {
          await eng("POST", keyBase() + "/revoke", { body: { id: String(id) } });
          await eng("POST", keyBase() + "/delete", { body: { id: String(id) } });
        } else throw e;
      }
      return ok({ ok: true });
    },

    async revealClientKey(id) {
      if (family === "ext") {
        if (String(id) !== "extgw_" + extProvider) return err(404, "密钥不存在", "not_found");
        await refreshExtKey();
        return ok({ ok: true, token: extApiKeyCache.key });
      }
      const raw = await fetchKeysRaw();
      const rec = raw.find((r) => String(r.id) === String(id));
      if (!rec) return err(404, "密钥不存在", "not_found");
      const pt = rec.plaintext;
      if (pt && typeof pt === "string") return ok({ ok: true, token: pt });
      return err(409, "该密钥在引擎中未保存明文（原生默认只存哈希）。若由本控制台创建时已自动保存明文；可在原生页面重新保存明文或新建密钥", "plaintext_not_stored");
    },

    async batchClientKeys({ body }) {
      if (family === "ext") return err(501, "外部网关固定 Key 不支持批量启停/删除", "not_supported");
      const b = body || {};
      let affectedCount = 0;
      const errors = [];
      for (const id of b.ids || []) {
        try {
          if (b.action === "delete") await adapter.deleteClientKey(String(id));
          else await adapter.updateClientKey(String(id), { body: { enabled: b.action === "enable" } });
          affectedCount++;
        } catch (e) { errors.push({ id, message: e.message }); }
      }
      return ok({ ok: errors.length === 0, action: b.action, affectedCount, envDeletedCount: 0, errors });
    },

    async purgeExpiredClientKeys() {
      if (family === "ext") return ok({ ok: true, purgedCount: 0, remainingCount: 1, note: "外部网关固定 Key 无过期项" });
      // 引擎 Key 无过期字段：清理已吊销（revoked）的密钥（与 purge 清理无效密钥一致）
      const raw = await fetchKeysRaw();
      const revoked = raw.filter((r) => r.revoked === true);
      let purgedCount = 0;
      for (const r of revoked) {
        try { await eng("POST", keyBase() + "/delete", { body: { id: String(r.id) } }); purgedCount++; } catch { /* ignore */ }
      }
      return ok({ ok: true, purgedCount, remainingCount: raw.length - purgedCount });
    },

    // 日志
    async getLogsRaw() {
      const p = family === "trae" ? "/api/trae/gateway/logs" : family === "qoder" ? "/api/qoder/gateway/logs" : "/api/gateway/logs";
      if (family === "ext") {
        const r = await eng("GET", "/api/external-gateway/usage", { query: { provider: extProvider } });
        const rows = Array.isArray(r.data) ? r.data : (Array.isArray(r.logs) ? r.logs : []);
        return rows.slice().reverse().map((x, i) => ({ ...x, _srcIdx: i }));
      }
      const r = await eng("GET", p);
      const logs = Array.isArray(r.logs) ? r.logs : (Array.isArray(r) ? r : []);
      // 引擎环形日志通常按时间顺序存，最新在末尾；统一排成最新在前交给 normalizeLog 再按时间排序
      return logs.slice().reverse();
    },
    async getLogRaw(id) {
      const all = await adapter.getLogsRaw();
      return all.find((l, i) => String(l.id || l.request_id || l.reqId || `bs_${l.ts || l.timestamp || 0}_${i}`) === String(id) || (l.ts && `bs_${l.ts}_${i}` === String(id))) || null;
    },
    async clearLogs() {
      const p = family === "trae" ? "/api/trae/gateway/logs/clear" : family === "qoder" ? "/api/qoder/gateway/logs/clear" : "/api/gateway/logs/clear";
      if (family === "ext") return err(501, "外部网关请求记录由其内置账本保存，不支持通过控制台清空（可在原生 WebUI 操作）", "not_supported");
      await eng("POST", p, { body: {} });
      return ok({ ok: true });
    },

    // 设置
    async getSettings() { return getSettingsReal(); },
    async updateSettings({ body }) {
      const b = body || {};
      if ("egressProxyUrl" in b && String(b.egressProxyUrl || "").trim()) {
        return err(400, "buddy-switch 引擎仅支持「跟随系统环境代理」（upstream_via_proxy），不支持在引擎内填写固定代理 URL", "not_supported");
      }
      if ("lbStrategy" in b && family === "wb") {
        await eng("POST", "/api/gateway/strategy", { body: { region, strategy: lbToStrategy(String(b.lbStrategy)) } });
      } else if ("lbStrategy" in b && family !== "wb") {
        return err(400, "当前引擎产品线不支持通过该接口切换账号选择策略（仅 WorkBuddy 网关支持 strategy）", "not_supported");
      }
      if ("maxInflightPerSlot" in b || "egressProxyMode" in b) {
        const cur = await readEngineConfig();
        const merged = JSON.parse(JSON.stringify(cur));
        if ("maxInflightPerSlot" in b) {
          const n = Number(b.maxInflightPerSlot);
          if (!Number.isFinite(n) || n < 0) return err(400, "maxInflightPerSlot 必须为非负整数", "invalid_max_inflight");
          if (merged.pool && typeof merged.pool === "object") merged.pool.max_in_flight = n;
          else merged.pool = { max_in_flight: n };
        }
        if ("egressProxyMode" in b) {
          if (!["system", "manual"].includes(String(b.egressProxyMode))) return err(400, "egressProxyMode 仅支持 system/manual", "invalid_proxy_mode");
          merged.upstream_via_proxy = b.egressProxyMode === "system";
        }
        await eng("POST", configSavePath(), { body: { config: merged, ...(family === "qoder" ? { scope } : {}) } });
      }
      return ok({ ok: true, settings: await getSettingsReal() });
    },

    // 在线测试（真实走引擎网关 HTTP /v1/chat/completions，返回真实 OpenAI JSON）
    async playground({ body }) {
      const model = String(body?.model || "").trim();
      const prompt = String(body?.prompt || "").trim();
      if (!model || !prompt) return err(400, "model 和 prompt 不能为空", "invalid_request");
      const cred = await ensurePlaygroundCredential();
      const r = await httpJson(cred.baseUrl + "/v1/chat/completions", {
        method: "POST", timeoutMs: 120000,
        headers: { Authorization: `Bearer ${cred.token}`, "Content-Type": "application/json" },
        body: { model, messages: [{ role: "user", content: prompt }], stream: false },
      });
      if (!r.data || r.status >= 400) {
        const msg = r.data?.error?.message || r.data?.message || r.error || r.text?.slice(0, 300) || `HTTP ${r.status}`;
        return err(r.status >= 400 && r.status < 600 ? r.status : 502, `在线测试上游失败：${msg}`, "playground_upstream_error");
      }
      return ok(r.data);
    },

    async oauthStart({ body }) {
      if (family === "wb") {
        const r = await eng("POST", "/api/oauth/start", { body: { region }, timeoutMs: 30000 });
        if (!r.loginId || !r.verificationUri) return err(502, "引擎未返回有效 OAuth 授权地址", "oauth_error");
        return ok({ flowId: r.loginId, authUrl: r.verificationUri, expiresIn: r.expiresIn || 600 });
      }
      if (family === "trae") {
        const r = await eng("POST", "/api/trae/oauth/start", { body: { variant }, timeoutMs: 30000 });
        const url = r.verificationUri || r.url || r.authUrl || r.auth_url;
        if (!r.loginId || !url) return err(502, "引擎未返回有效 OAuth 授权地址", "oauth_error");
        return ok({ flowId: r.loginId, authUrl: url, expiresIn: r.expiresIn || 600 });
      }
      if (family === "qoder") {
        const r = await eng("POST", "/api/qoder/oauth/start", { body: { scope }, timeoutMs: 30000 });
        const url = r.verificationUri || r.url || r.authUrl;
        if (!r.loginId || !url) return err(502, "引擎未返回有效 OAuth 授权地址", "oauth_error");
        return ok({ flowId: r.loginId, authUrl: url, expiresIn: r.expiresIn || 600 });
      }
      if (extProvider === "raccoon") {
        const r = await eng("POST", "/api/external-credits/raccoon/authorize/start", { body: {}, timeoutMs: 30000 });
        const lid = r.loginId || r.login_id || r.id, url = r.url || r.authUrl || r.auth_url || r.verificationUri;
        if (lid && url) return ok({ flowId: lid, authUrl: url, expiresIn: 600 });
        return err(502, `小浣熊授权发起返回异常：${JSON.stringify(r).slice(0, 200)}`, "oauth_error");
      }
      return err(501, `${extProvider === "loomy" ? "Loomy 需手机号短信验证码登录" : "豆包需网页 Cookie 登录"}，请点击下方「本机导入」或在原生 WebUI（${UPSTREAM}）登录添加`, "login_flow_requires_native_ui");
    },

    async oauthStatus({ query }) {
      const flowId = String(query?.get?.("flowId") || "");
      if (!flowId) return err(400, "缺少 flowId", "invalid_request");
      let r;
      if (family === "wb") r = await eng("POST", "/api/oauth/status", { body: { loginId: flowId, region }, timeoutMs: 30000 });
      else if (family === "trae") r = await eng("POST", "/api/trae/oauth/status", { body: { loginId: flowId }, timeoutMs: 30000 });
      else if (family === "qoder") r = await eng("POST", "/api/qoder/oauth/status", { body: { loginId: flowId, scope }, timeoutMs: 30000 });
      else if (extProvider === "raccoon") r = await eng("GET", "/api/external-credits/raccoon/authorize/status", { query: { loginId: flowId } });
      else return err(400, "未知授权会话", "invalid_flow");
      const done = r.done === true || r.status === "completed" || r.status === "done" || r.state === "done";
      const error = r.error || (done && r.ok === false ? "授权失败" : null);
      if (done && !error) return ok({ status: "completed", done: true });
      if (done && error) return ok({ status: "error", done: true, error: String(error) });
      if (r.status === "failed" || r.state === "failed" || r.state === "error") return ok({ status: "error", error: String(error || "授权失败") });
      return ok({ status: "pending", done: false });
    },

    async getSchedule() {
      const sc = await eng("GET", "/api/schedule/config");
      return schedConfigToTasks(sc);
    },

    async saveSchedule({ body }) {
      const cur = await eng("GET", "/api/schedule/config");
      const next = { ...cur };
      const applyOne = (key, patch) => {
        if (!key) return;
        if (patch && typeof patch === "object") {
          if ("enabled" in patch) next[`${key}_enabled`] = !!patch.enabled;
          if (Array.isArray(patch.times)) next[`${key}_times`] = patch.times.map(String).filter((s) => /^\d{2}:\d{2}$/.test(s)).slice(0, 12);
          if ("jitter_minutes" in patch) next[`${key}_jitter_minutes`] = Math.max(0, Math.trunc(Number(patch.jitter_minutes) || 0));
        }
      };
      if (body?.tasks && typeof body.tasks === "object" && !Array.isArray(body.tasks)) for (const [k, p] of Object.entries(body.tasks)) applyOne(k, p);
      else if (typeof body?.key === "string") applyOne(body.key, body);
      else if (Array.isArray(body?.tasks)) for (const p of body.tasks) applyOne(String(p.key || ""), p);
      else return err(400, "需要 key 或 tasks 字段", "invalid_request");
      const saved = await eng("POST", "/api/schedule/config", { body: { config: next } });
      return ok({ ...schedConfigToTasks(saved), ok: true });
    },

    async runTask({ body }) {
      const task = String(body?.action || body?.key || body?.task || "").trim();
      if (!task) return err(400, "缺少任务标识 action/key", "invalid_request");
      // 前端支持签到/保活等任务键；映射源别名（如 quota_refresh 不存在于引擎时如实返回 400）
      const r = await eng("POST", "/api/schedule/run", { body: { task }, timeoutMs: 180000 });
      const summary = typeof r === "string" ? r : (r.summary || r.message || r.result || (r.ok === false ? (r.error || "执行失败") : "已执行完成"));
      return ok({ ...r, ok: r.ok !== false, summary: String(summary) });
    },

    async getPrompts() { return ok({ ok: true, totalCount: 0, items: [] }); },
    async getVersion() {
      const h = await engSafe("GET", "/health");
      const gw = await engSafe("GET", "/api/gateway/status");
      const ver = String(gw.data?.version || h.data?.version || "unknown");
      return { ok: true, currentVersion: ver, latestVersion: ver, hasUpdate: false, releaseNotes: "", releaseUrl: "", repo: "", updateInProgress: false, selfUpdate: { enabled: false, canApply: false, canRollback: false, builtinVersion: ver, currentVersion: ver, reason: "buddy-switch 引擎不支持在线自更新，请手动更新 buddy-switch.exe", supervised: false } };
    },

    async handleCustom(method, p, { query, body } = {}) {
      // 扩展钩子：供项目把引擎专属只读/管理接口安全映射到自定义页面请求
      if (method === "GET" && p === "/v1/admin/engine/strategy-info") return ok(await engSafe("GET", "/api/gateway/strategy", { query: { region } }));
      return null;
    },

    async probeUpstream() {
      const h = await httpJson(UPSTREAM + "/health", { timeoutMs: 3000 });
      return { ok: h.status === 200 && h.data && (h.data.ok === true || typeof h.data.version === "string"), status: h.status, version: h.data?.version || "" };
    },
  };
  return adapter;
}
