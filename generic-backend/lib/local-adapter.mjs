// 本地真实后端适配器（mode: "local" 使用）：此时 generic-backend 本身就是项目后端，
// data/console/*.json 是唯一权威存储（不存在双写/影子库）。搭配 lib/local-gateway.mjs 提供真实推理转发与网关密钥鉴权。
import fs from "node:fs";
import path from "node:path";
import { randomHex, maskToken, num, validProxyUrl, isoNow, stripSecrets } from "./util.mjs";
import { normalizeAccount, normalizeModel, publicAccount } from "./normalize.mjs";
import { httpJson } from "./http-proxy.mjs";

const DEFAULT_SETTINGS = {
  lbStrategy: "quota-first",
  maxInflightPerSlot: 2,
  egressProxyMode: "system",
  egressProxyUrl: "",
  sessionAffinityEnabled: true,
  sessionAffinityTtlSeconds: 7200,
  autoDisableExhaustedKeys: false,
  upstreamBaseUrl: "",
  clientContractBlockOnDrift: false,
};
const LB_STRATEGIES = new Set(["quota-aware", "quota-first", "least-busy", "round-robin"]);
const LB_ALIASES = { credits: "quota-first", lru: "round-robin" };

export function createLocalAdapter(ctx) {
  const { store, rootDir, config } = ctx;
  const cfgDefaults = config.settingsDefaults && typeof config.settingsDefaults === "object" ? config.settingsDefaults : {};
  const readModelsFile = () => store.readJSON("models.json", { models: [] }) || { models: [] };
  const readModelState = () => store.readJSON("model-state.json", null);
  const readAccounts = () => (store.readJSON("accounts.json", []) || []).map((a, i) => normalizeAccount(a, i));
  const saveAccounts = (arr) => store.writeJSON("accounts.json", arr.map((a, i) => ({ ...a, maskedKey: a.maskedKey || maskToken(a.apiKey) })));
  const readClientKeys = () => store.readJSON("client-keys.json", []) || [];
  const saveClientKeys = (arr) => store.writeJSON("client-keys.json", arr);

  function getSettings() {
    return { ...DEFAULT_SETTINGS, ...cfgDefaults, ...(store.readJSON("settings.json", {}) || {}) };
  }

  function effectiveModels() {
    const mf = readModelsFile();
    const models = Array.isArray(mf.models) ? mf.models.map(normalizeModel) : [];
    const st = readModelState();
    let disabled;
    if (st && Array.isArray(st.disabled)) {
      disabled = new Set(st.disabled.map(String));
    } else {
      disabled = new Set((mf.disabledModels || []).map(String));
    }
    const list = models.map((m) => ({ ...m, enabled: !disabled.has(m.id) }));
    if (!list.length && config.local?.defaultModels) {
      for (const id of config.local.defaultModels) list.push(normalizeModel({ id, displayName: id, enabled: !disabled.has(id), pool: "local" }));
    }
    return { models: list, disabledModels: [...disabled] };
  }

  function clientKeysView(logs = readLogs()) {
    // 单次 O(N) 建索引，避免 O(密钥数 × 日志数) 嵌套扫描
    const byId = new Map(), byName = new Map();
    for (const l of logs) {
      const t = Date.parse(l.startedAt || 0) || 0;
      const add = (map, key) => {
        if (!key) return;
        let s = map.get(key);
        if (!s) { s = { requests: 0, inputTokens: 0, outputTokens: 0, lastMs: 0, times: [] }; map.set(key, s); }
        s.requests += 1; s.inputTokens += num(l.inputTokens, 0); s.outputTokens += num(l.outputTokens, 0);
        if (t > s.lastMs) s.lastMs = t;
      };
      add(byId, l.clientKeyId);
      if (!l.clientKeyId) add(byName, l.clientKeyName);
    }
    return readClientKeys().map((k) => {
      const resetMs = k.statsResetAt ? Date.parse(k.statsResetAt) : 0;
      let s = null;
      if (resetMs) {
        s = { requests: 0, inputTokens: 0, outputTokens: 0, lastMs: 0 };
        for (const l of logs) {
          const t = Date.parse(l.startedAt || 0) || 0;
          if (t < resetMs) continue;
          if ((l.clientKeyId && l.clientKeyId === k.id) || (!l.clientKeyId && l.clientKeyName === k.name)) {
            s.requests += 1; s.inputTokens += num(l.inputTokens, 0); s.outputTokens += num(l.outputTokens, 0);
            if (t > s.lastMs) s.lastMs = t;
          }
        }
      } else s = byId.get(k.id) || byName.get(k.name) || { requests: 0, inputTokens: 0, outputTokens: 0, lastMs: 0 };
      const { requests, inputTokens, outputTokens } = s;
      const lastMs = s.lastMs || 0;
      const expMs = k.expiresAt ? Date.parse(k.expiresAt) : NaN;
      return {
        id: k.id, name: k.name, maskedToken: k.maskedToken || maskToken(k.token),
        enabled: k.enabled !== false, allowAllModels: k.allowAllModels !== false,
        allowedModels: Array.isArray(k.allowedModels) ? k.allowedModels : [],
        accountGroup: k.accountGroup ?? null, maxRequests: k.maxRequests ?? null,
        maxConcurrent: k.maxConcurrent ?? null, perIpMaxConcurrent: k.perIpMaxConcurrent ?? null,
        expiresAt: k.expiresAt ?? null, isExpired: Number.isFinite(expMs) && expMs < Date.now(),
        isQuotaExhausted: k.maxRequests != null && requests >= Number(k.maxRequests),
        createdAt: k.createdAt || isoNow(), source: "local-gateway",
        stats: { requests, inputTokens, outputTokens, ...(lastMs ? { lastUsedAt: isoNow(lastMs) } : {}) },
      };
    });
  }

  function readLogs() {
    return store.readJSONLinesCached("logs.jsonl", 16 * 1024 * 1024);
  }

  async function applyGroupToAccounts(groupName, action, newName = null) {
    await store.updateJSON("accounts.json", [], (cur) => {
      let changed = false;
      for (const a of Array.isArray(cur) ? cur : []) {
        const g = a.group ?? a.accountGroup ?? null;
        if (action === "rename" && g === groupName) { a.group = newName; changed = true; }
        if (action === "delete" && g === groupName) { a.group = null; changed = true; }
      }
      return changed ? cur : cur;
    });
  }

  const adapter = {
    kind: "local",
    capabilities: {
      accountsWrite: true, keysOwnedByAdapter: false, localImport: false, oauth: false, cloudAgents: false,
      cloudSessions: false, chatAgents: false, proxyAssign: true, tasksSchedule: true, playground: true,
      settingsLocal: true, prompts: false, selfUpdate: false, modelSync: true,
    },
    isLocal: true,

    clientKeyListInternal: () => readClientKeys(),
    publicAccounts: () => readAccounts().map(publicAccount),
    getSettingsInternal: getSettings,

    async getQuota({ query } = {}) {
      const includeDisabled = query?.get?.("includeDisabled") === "1" || query?.get?.("includeDisabled") === "true";
      const all = readAccounts();
      return { allAccounts: all, accounts: includeDisabled ? all : all.filter((a) => a.enabled !== false), lbStrategy: getSettings().lbStrategy };
    },

    async refreshQuotas({ force = false } = {}) {
      // 真实刷新：先并发探测，再按 slotId 原子合并到最新数据（探测期间用户增删改账号绝不丢失/回滚）
      const snapshot = readAccounts();
      const s = getSettings();
      const results = new Map();
      for (const a of snapshot) {
        const base = String(a.baseUrl || s.upstreamBaseUrl || "").replace(/\/+$/, "");
        if (!base || !a.apiKey) continue;
        const r = await httpJson(base + (base.endsWith("/v1") ? "/models" : "/v1/models"), { headers: { Authorization: `Bearer ${a.apiKey}` }, timeoutMs: 8000 });
        results.set(a.slotId, { healthy: r.status === 200, lastCheckedAt: isoNow() });
      }
      if (results.size) {
        await store.updateJSON("accounts.json", [], (cur) => (Array.isArray(cur) ? cur : []).map((a) => {
          const patch = results.get(a.slotId);
          return patch ? { ...a, ...patch } : a;
        }));
      }
      return { refreshed: results.size };
    },

    async createAccount({ body }) {
      const b = body && typeof body === "object" ? body : {};
      const apiKey = String(b.apiKey || b.token || b.access_token || b.accessToken || "").trim();
      if (!apiKey) return { status: 400, body: { ok: false, error: { message: "apiKey 不能为空", type: "invalid_request" } } };
      if (b.proxyUrl && !validProxyUrl(String(b.proxyUrl))) return { status: 400, body: { ok: false, error: { message: "proxyUrl 格式非法", type: "invalid_proxy_url" } } };
      const all = readAccounts();
      let acc = all.find((a) => a.apiKey === apiKey);
      if (!acc) {
        acc = normalizeAccount({
          slotId: "slot_" + randomHex(6), label: String(b.label || b.name || "").trim() || `账号${all.length + 1}`,
          apiKey, enabled: b.enabled !== false, healthy: true, maskedKey: maskToken(apiKey),
          group: b.group ?? null, proxyUrl: String(b.proxyUrl || b.proxy || "").trim(),
          baseUrl: String(b.baseUrl || "").trim(), chatAgentId: String(b.chatAgentId || "").trim(),
          authType: String(b.authType || "apikey"), addedAt: Date.now(), quota: b.quota,
        }, all.length);
        all.push(acc);
        saveAccounts(all);
      }
      return { body: { ok: true, slot: publicAccount(acc), created: true } };
    },

    async updateAccount(slotId, { body }) {
      const b = body && typeof body === "object" ? body : {};
      const all = readAccounts();
      const idx = all.findIndex((a) => a.slotId === slotId);
      if (idx < 0) return { status: 404, body: { ok: false, error: { message: "账号不存在: " + slotId, type: "not_found" } } };
      const acc = all[idx];
      if ("enabled" in b) acc.enabled = !!b.enabled;
      if ("label" in b || "name" in b || "remark" in b) acc.label = String(b.label ?? b.name ?? b.remark ?? "").trim() || acc.label;
      if ("group" in b) acc.group = b.group ?? null;
      if ("proxyUrl" in b || "proxy" in b) {
        const val = String(b.proxyUrl ?? b.proxy ?? "").trim();
        if (val && !validProxyUrl(val)) return { status: 400, body: { ok: false, error: { message: "proxyUrl 格式非法", type: "invalid_proxy_url" } } };
        acc.proxyUrl = val;
      }
      if ("apiKey" in b && String(b.apiKey).trim()) acc.apiKey = String(b.apiKey).trim();
      if ("baseUrl" in b) acc.baseUrl = String(b.baseUrl || "").trim();
      if ("chatAgentId" in b) acc.chatAgentId = String(b.chatAgentId || "").trim();
      if (b.clearCooldown === true) { acc.cooldownRemainingMs = 0; acc.healthy = true; }
      acc.maskedKey = maskToken(acc.apiKey);
      all[idx] = normalizeAccount(acc, idx);
      saveAccounts(all);
      return { body: { ok: true } };
    },

    async deleteAccount(slotId) {
      const all = readAccounts();
      const next = all.filter((a) => a.slotId !== slotId);
      if (next.length === all.length) return { status: 404, body: { ok: false, error: { message: "账号不存在: " + slotId, type: "not_found" } } };
      saveAccounts(next);
      return { body: { ok: true } };
    },

    async batchAccounts({ body }) {
      const b = body && typeof body === "object" ? body : {};
      const action = String(b.action || "");
      const ids = new Set(Array.isArray(b.slotIds) ? b.slotIds.map(String) : []);
      const all = readAccounts();
      let affected = 0, changed = 0;
      const reports = [];
      if (action === "delete") {
        const keep = all.filter((a) => !ids.has(a.slotId));
        affected = all.length - keep.length; changed = affected;
        saveAccounts(keep);
        return { body: { ok: true, action, affected, changed, okCount: affected, failedCount: 0 } };
      } else if (action === "enable" || action === "disable") {
        for (const a of all) if (ids.has(a.slotId)) { affected++; if (a.enabled !== (action === "enable")) { a.enabled = action === "enable"; changed++; } }
      } else if (action === "recheck") {
        const patches = new Map();
        for (const a of all) if (ids.has(a.slotId)) {
          affected++;
          const base = String(a.baseUrl || getSettings().upstreamBaseUrl || "").replace(/\/+$/, "");
          if (base && a.apiKey) {
            const r = await httpJson(base + (base.endsWith("/v1") ? "/models" : "/v1/models"), { headers: { Authorization: `Bearer ${a.apiKey}` }, timeoutMs: 8000 });
            patches.set(a.slotId, { healthy: r.status === 200, lastCheckedAt: isoNow() });
            reports.push({ slotId: a.slotId, ok: r.status === 200, status: r.status });
          } else {
            patches.set(a.slotId, { cooldownRemainingMs: 0, healthy: true });
            reports.push({ slotId: a.slotId, ok: true, status: "ok" });
          }
          changed++;
        }
        if (patches.size) {
          await store.updateJSON("accounts.json", [], (cur) => (Array.isArray(cur) ? cur : []).map((a) => patches.has(a.slotId) ? { ...a, ...patches.get(a.slotId) } : a));
          return { body: { ok: reports.every((r) => r.ok), action, affected, changed, okCount: affected - reports.filter((r) => !r.ok).length, failedCount: reports.filter((r) => !r.ok).length, reports } };
        }
      } else if (action === "set-group") {
        const group = b.group === undefined ? null : (b.group === null ? null : String(b.group).trim() || null);
        if (group) { const gs = store.readJSON("groups.json", []) || []; if (!gs.includes(group)) { gs.push(group); store.writeJSON("groups.json", gs); } }
        for (const a of all) if (ids.has(a.slotId)) { affected++; a.group = group; changed++; }
      } else if (action === "set-proxy") {
        const rawList = Array.isArray(b.proxyUrls) && b.proxyUrls.length ? b.proxyUrls.map(String) : [String(b.proxyUrl ?? "")];
        const list = rawList.map((s) => s.trim()).map((s) => (["direct", "直连"].includes(s.toLowerCase()) ? "" : s));
        for (const s of list) if (s && !validProxyUrl(s)) return { status: 400, body: { ok: false, error: { message: "代理地址格式非法: " + s, type: "invalid_proxy_url" } } };
        const targets = all.filter((a) => ids.has(a.slotId));
        targets.forEach((a, i) => { const v = list[i % list.length] || ""; if (a.proxyUrl !== v) changed++; a.proxyUrl = v; affected++; });
      } else {
        return { status: 400, body: { ok: false, error: { message: "未知批量动作: " + action, type: "invalid_action" } } };
      }
      saveAccounts(all);
      const failedCount = reports.filter((r) => !r.ok).length;
      return { body: { ok: failedCount === 0, action, affected, changed, okCount: affected - failedCount, failedCount, reports } };
    },

    async recheckAccount(slotId) {
      return adapter.batchAccounts({ body: { action: "recheck", slotIds: [slotId] } });
    },

    async exportAccounts({ body }) {
      const ids = new Set(Array.isArray(body?.slotIds) ? body.slotIds.map(String) : []);
      const accounts = readAccounts().filter((a) => !ids.size || ids.has(a.slotId));
      const credentials = accounts.map((a) => ({ apiKey: a.apiKey || "", enabled: a.enabled !== false, label: a.label || "", group: a.group ?? null, proxyUrl: a.proxyUrl || "", baseUrl: a.baseUrl || "", chatAgentId: a.chatAgentId || "" }));
      const exported_data = accounts.map((a) => ({
        id: a.slotId, uid: a.slotId, email: a.email || "", nickname: a.label || "",
        access_token: a.apiKey || "", refresh_token: a.refreshToken || "", token_type: "Bearer",
        expires_at: a.expiresAt || 0, domain: a.baseUrl || "", label: a.label || "", group: a.group ?? null,
        proxy: a.proxyUrl || "", enabled: a.enabled !== false, base_url: a.baseUrl || "",
      }));
      return { body: { ok: true, exportedAt: isoNow(), version: 1, credentials, account_count: exported_data.length, exported_data } };
    },

    async importAccounts({ body }) {
      const list = Array.isArray(body) ? body : Array.isArray(body?.credentials) ? body.credentials : Array.isArray(body?.exported_data) ? body.exported_data : Array.isArray(body?.accounts) ? body.accounts : (body && typeof body === "object" && (body.apiKey || body.access_token || body.accessToken || body.token) ? [body] : []);
      if (!list.length) return { status: 400, body: { ok: false, error: { message: "未找到可导入的凭证记录", type: "invalid_import" } } };
      const all = readAccounts();
      let added = 0, updated = 0, skipped = 0;
      const errors = [];
      for (const raw of list) {
        const apiKey = String(typeof raw === "string" ? raw : (raw?.apiKey || raw?.access_token || raw?.accessToken || raw?.token || "")).trim();
        if (!apiKey) { skipped++; continue; }
        const proxyUrl = String(raw?.proxyUrl || raw?.proxy || "").trim();
        if (proxyUrl && !validProxyUrl(proxyUrl)) { skipped++; errors.push({ label: raw?.label || "", error: "proxyUrl 非法" }); continue; }
        const label = String(typeof raw === "string" ? "" : (raw?.label || raw?.nickname || raw?.email || raw?.name || "")).trim();
        const group = (typeof raw === "object" && (raw?.group ?? raw?.accountGroup)) ?? null;
        const baseUrl = String(raw?.baseUrl || raw?.base_url || raw?.domain || "").trim().replace(/\/+$/, "");
        const existing = all.find((a) => a.apiKey === apiKey);
        if (existing) {
          if (label) existing.label = label;
          if (group !== undefined) existing.group = group;
          if (proxyUrl) existing.proxyUrl = proxyUrl;
          if (baseUrl) existing.baseUrl = baseUrl;
          updated++;
        } else {
          all.push(normalizeAccount({ slotId: "slot_" + randomHex(6), label: label || `账号${all.length + 1}`, apiKey, maskedKey: maskToken(apiKey), enabled: raw?.enabled !== false, healthy: true, group, proxyUrl, baseUrl, authType: "apikey", addedAt: Date.now() }, all.length));
          added++;
        }
      }
      saveAccounts(all);
      return { body: { ok: true, imported: added + updated, added, updated, skipped, errors } };
    },

    async listGroupNames() {
      return store.readJSON("groups.json", []) || [];
    },
    async createGroup(name) {
      await store.updateJSON("groups.json", [], (cur) => { const arr = Array.isArray(cur) ? cur : []; if (!arr.includes(name)) arr.push(name); return arr; });
      return { body: { ok: true, name } };
    },
    async renameGroup(oldName, newName) {
      await store.updateJSON("groups.json", [], (cur) => { const arr = Array.isArray(cur) ? cur.map((g) => g === oldName ? newName : g) : []; return [...new Set(arr)]; });
      await applyGroupToAccounts(oldName, "rename", newName);
      return { body: { ok: true, oldName, newName } };
    },
    async deleteGroup(name) {
      await store.updateJSON("groups.json", [], (cur) => (Array.isArray(cur) ? cur.filter((g) => g !== name) : []));
      await applyGroupToAccounts(name, "delete");
      return { body: { ok: true } };
    },

    async getModels() { return effectiveModels(); },

    async batchModels({ body }) {
      const b = body && typeof body === "object" ? body : {};
      const action = String(b.action || "");
      const eff = effectiveModels();
      const catalogIds = new Set(eff.models.map((m) => m.id));
      const allIds = new Set([...catalogIds, ...(Array.isArray(b.allCatalogIds) ? b.allCatalogIds.map(String) : [])]);
      const selected = new Set(Array.isArray(b.models) ? b.models.map(String) : []);
      let disabled = new Set(eff.disabledModels);
      if (action === "enable") {
        for (const id of selected) { disabled.delete(id); }
      } else if (action === "disable") {
        for (const id of selected) { if (catalogIds.has(id)) disabled.add(id); } // 忽略不存在的模型 id，防止污染禁用集
      } else if (action === "enable_all") {
        disabled = new Set();
      } else if (action === "set_only_enabled") {
        disabled = new Set([...allIds].filter((id) => !selected.has(id)));
      } else {
        return { status: 400, body: { ok: false, error: { message: "action 仅支持 enable | disable | enable_all | set_only_enabled", type: "invalid_action" } } };
      }
      store.writeJSON("model-state.json", { disabled: [...disabled], updatedAt: isoNow() });
      return { body: { ok: true } };
    },

    async syncModels() {
      const s = getSettings();
      const accounts = readAccounts().filter((a) => a.enabled !== false && a.apiKey);
      const upstream = accounts[0] ? String(accounts[0].baseUrl || s.upstreamBaseUrl || "").replace(/\/+$/, "") : String(s.upstreamBaseUrl || "").replace(/\/+$/, "");
      if (!upstream || !accounts.length) {
        return { status: 400, body: { ok: false, error: { message: "本地模式同步模型需要先在账号里配置 baseUrl 和 apiKey（或设置 upstreamBaseUrl）", type: "upstream_not_configured" } } };
      }
      const base = upstream.endsWith("/v1") ? upstream : upstream + "/v1";
      const r = await httpJson(base + "/models", { headers: { Authorization: `Bearer ${accounts[0].apiKey}` }, timeoutMs: 20000 });
      if (!r.ok || !r.data) return { status: r.status || 502, body: { ok: false, error: { message: `上游模型目录拉取失败 HTTP ${r.status}`, type: "upstream_error" } } };
      const raw = Array.isArray(r.data.data) ? r.data.data : Array.isArray(r.data.models) ? r.data.models : [];
      const old = readModelsFile();
      const prevMap = new Map((old.models || []).map((m) => [m.id, m]));
      const merged = raw.map((m) => ({ ...prevMap.get(m.id), ...m, id: m.id, displayName: m.display_name || m.name || m.id, pool: "upstream" }));
      store.writeJSON("models.json", { models: merged, disabledModels: readModelState()?.disabled || old.disabledModels || [], syncedAt: isoNow() });
      return { body: { ok: true, synced: merged.length } };
    },

    async listClientKeys() {
      return clientKeysView(readLogs());
    },

    async createClientKey({ body }) {
      const b = body && typeof body === "object" ? body : {};
      const allowAllModels = b.allowAllModels !== false;
      const allowedModels = Array.isArray(b.allowedModels) ? b.allowedModels.map(String).filter(Boolean) : [];
      if (!allowAllModels && !allowedModels.length) return { status: 400, body: { ok: false, error: { message: "allowAllModels=false 时 allowedModels 至少 1 项", type: "invalid_request" } } };
      const list = readClientKeys();
      const custom = String(b.customToken || b.token || "").trim();
      const raw = custom || ("wbk_" + randomHex(20));
      if (list.some((k) => k.token === raw)) return { status: 409, body: { ok: false, error: { message: "自定义 Token 已存在", type: "duplicate_token" } } };
      const key = {
        id: "gk_" + randomHex(8), name: String(b.name || "新密钥").trim() || "新密钥", token: raw, maskedToken: maskToken(raw),
        enabled: b.enabled !== false, allowAllModels, allowedModels, accountGroup: b.accountGroup ?? null,
        maxRequests: b.maxRequests != null ? Number(b.maxRequests) : null,
        maxConcurrent: b.maxConcurrent != null ? Number(b.maxConcurrent) : null,
        perIpMaxConcurrent: b.perIpMaxConcurrent != null ? Number(b.perIpMaxConcurrent) : null,
        expiresAt: b.expiresAt || null, createdAt: isoNow(),
      };
      list.push(key);
      saveClientKeys(list);
      const views = clientKeysView();
      const view = views.find((x) => x.id === key.id);
      return { body: { ok: true, key: view, rawToken: raw, createdKeyId: key.id, clientKeys: views } };
    },

    async updateClientKey(id, { body }) {
      const b = body && typeof body === "object" ? body : {};
      const list = readClientKeys();
      const key = list.find((k) => k.id === id);
      if (!key) return { status: 404, body: { ok: false, error: { message: "密钥不存在", type: "not_found" } } };
      if ("name" in b && String(b.name).trim()) key.name = String(b.name).trim();
      if ("enabled" in b) key.enabled = !!b.enabled;
      if ("allowAllModels" in b) key.allowAllModels = !!b.allowAllModels;
      if ("allowedModels" in b) key.allowedModels = Array.isArray(b.allowedModels) ? b.allowedModels.map(String).filter(Boolean) : [];
      if ("accountGroup" in b) key.accountGroup = b.accountGroup ?? null;
      if ("maxRequests" in b) key.maxRequests = b.maxRequests == null ? null : Number(b.maxRequests);
      if ("maxConcurrent" in b) key.maxConcurrent = b.maxConcurrent == null ? null : Number(b.maxConcurrent);
      if ("perIpMaxConcurrent" in b) key.perIpMaxConcurrent = b.perIpMaxConcurrent == null ? null : Number(b.perIpMaxConcurrent);
      if ("expiresAt" in b) key.expiresAt = b.expiresAt || null;
      if (b.resetRequests === true) key.statsResetAt = isoNow();
      if (key.allowAllModels === false && (!key.allowedModels || !key.allowedModels.length)) return { status: 400, body: { ok: false, error: { message: "allowAllModels=false 时 allowedModels 至少 1 项", type: "invalid_request" } } };
      saveClientKeys(list);
      return { body: { ok: true, key: clientKeysView().find((x) => x.id === id) } };
    },

    async deleteClientKey(id) {
      const list = readClientKeys();
      const next = list.filter((k) => k.id !== id);
      if (next.length === list.length) return { status: 404, body: { ok: false, error: { message: "密钥不存在", type: "not_found" } } };
      saveClientKeys(next);
      return { body: { ok: true, source: "local-gateway" } };
    },

    async revealClientKey(id) {
      const key = readClientKeys().find((k) => k.id === id);
      if (!key) return { status: 404, body: { ok: false, error: { message: "密钥不存在", type: "not_found" } } };
      return { body: { ok: true, token: key.token } };
    },

    async batchClientKeys({ body }) {
      const b = body && typeof body === "object" ? body : {};
      const action = String(b.action || "");
      if (!["enable", "disable", "delete"].includes(action)) return { status: 400, body: { ok: false, error: { message: "action 仅支持 enable/disable/delete", type: "invalid_action" } } };
      const ids = new Set(Array.isArray(b.ids) ? b.ids.map(String) : []);
      let list = readClientKeys(), affected = 0;
      if (action === "delete") { const before = list.length; list = list.filter((k) => !ids.has(k.id)); affected = before - list.length; }
      else for (const k of list) if (ids.has(k.id)) { const want = action === "enable"; if ((k.enabled !== false) !== want) { k.enabled = want; affected++; } }
      saveClientKeys(list);
      return { body: { ok: true, action, affectedCount: affected, envDeletedCount: 0 } };
    },

    async purgeExpiredClientKeys() {
      const list = readClientKeys();
      const now = Date.now();
      const kept = list.filter((k) => !(k.expiresAt && Date.parse(k.expiresAt) < now));
      saveClientKeys(kept);
      return { body: { ok: true, purgedCount: list.length - kept.length, remainingCount: kept.length } };
    },

    async getLogsRaw() {
      return readLogs();
    },
    async getLogRaw(id) {
      const all = await adapter.getLogsRaw();
      const hit = all.find((l) => String(l.id || l.traceId) === String(id));
      return hit || null;
    },
    async clearLogs() {
      store.truncate("logs.jsonl");
      return { body: { ok: true } };
    },

    async getSettings() { return { ...getSettings() }; },

    async updateSettings({ body }) {
      if (!body || typeof body !== "object" || Array.isArray(body)) return { status: 400, body: { ok: false, error: { message: "请求体必须是 JSON 对象", type: "invalid_request" } } };
      const patch = {};
      for (const [k, v] of Object.entries(body)) {
        if (k === "lbStrategy") {
          let val = String(v); if (LB_ALIASES[val]) val = LB_ALIASES[val];
          if (!LB_STRATEGIES.has(val)) return { status: 400, body: { ok: false, error: { message: "lbStrategy 仅支持 quota-aware | quota-first | least-busy | round-robin", type: "invalid_lb_strategy" } } };
          patch[k] = val;
        } else if (k === "maxInflightPerSlot") {
          const n = Number(v);
          if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) return { status: 400, body: { ok: false, error: { message: "maxInflightPerSlot 必须为非负整数", type: "invalid_max_inflight" } } };
          patch[k] = n;
        } else if (k === "egressProxyMode") {
          if (!["system", "manual"].includes(String(v))) return { status: 400, body: { ok: false, error: { message: "egressProxyMode 仅支持 system | manual", type: "invalid_proxy_mode" } } };
          patch[k] = String(v);
        } else if (k === "egressProxyUrl") {
          const val = String(v ?? "").trim();
          if (!validProxyUrl(val)) return { status: 400, body: { ok: false, error: { message: "egressProxyUrl 格式非法", type: "invalid_proxy_url" } } };
          patch[k] = val;
        } else if (k === "upstreamBaseUrl") {
          const val = String(v ?? "").trim().replace(/\/+$/, "");
          if (val && !/^https?:\/\//i.test(val)) return { status: 400, body: { ok: false, error: { message: "upstreamBaseUrl 必须是 http(s):// 地址", type: "invalid_url" } } };
          patch[k] = val;
        } else if (k === "sessionAffinityEnabled" || k === "autoDisableExhaustedKeys" || k === "clientContractBlockOnDrift") {
          patch[k] = !!v;
        } else if (k === "sessionAffinityTtlSeconds") {
          const n = Number(v); if (!Number.isFinite(n) || n < 0) return { status: 400, body: { ok: false, error: { message: "sessionAffinityTtlSeconds 非法", type: "invalid_request" } } }; patch[k] = Math.trunc(n);
        } else if (k.length <= 80 && !["__proto__", "constructor", "prototype"].includes(k)) {
          if (/password|secret|cookie|token/i.test(k)) return { status: 400, body: { ok: false, error: { message: `敏感设置字段 ${k} 不支持在通用设置明文保存`, type: "invalid_setting" } } };
          patch[k] = v;
        }
      }
      const merged = await store.updateJSON("settings.json", {}, (cur) => ({ ...DEFAULT_SETTINGS, ...cfgDefaults, ...(cur && typeof cur === "object" ? cur : {}), ...patch }));
      return { body: { ok: true, settings: merged } };
    },

    async getSchedule() {
      return store.readJSON("schedule.json", { tasks: [], scheduler: { enabled: true, running: true, last_tick: "", last_error: "" } });
    },

    async saveSchedule({ body }) {
      const cur = store.readJSON("schedule.json", { tasks: [], scheduler: {} }) || {};
      cur.tasks = Array.isArray(cur.tasks) ? cur.tasks : [];
      cur.scheduler = { enabled: true, running: true, last_tick: "", last_error: "", ...(cur.scheduler || {}) };
      const upsert = (key, patch) => {
        if (!key) return;
        let t = cur.tasks.find((x) => x.key === key);
        if (!t) { t = { key, label: String(patch?.label || key), enabled: false, times: [], jitter_minutes: 0, default_times: [], ran_today: false, last_ok: null, last_result: "" }; cur.tasks.push(t); }
        if (patch && typeof patch === "object") {
          if ("enabled" in patch) t.enabled = !!patch.enabled;
          if (Array.isArray(patch.times)) t.times = patch.times.map(String).filter((s) => /^\d{2}:\d{2}$/.test(s)).slice(0, 12);
          if ("jitter_minutes" in patch) t.jitter_minutes = Math.max(0, Math.min(120, Math.trunc(Number(patch.jitter_minutes) || 0)));
          if ("label" in patch && patch.label) t.label = String(patch.label);
          if ("url" in patch) t.url = String(patch.url || "");
        }
      };
      if (body?.tasks && typeof body.tasks === "object" && !Array.isArray(body.tasks)) for (const [k, p] of Object.entries(body.tasks)) upsert(k, p);
      else if (typeof body?.key === "string") upsert(body.key, body);
      else if (Array.isArray(body?.tasks)) for (const p of body.tasks) upsert(String(p.key || ""), p);
      else return { status: 400, body: { ok: false, error: { message: "需要 key 或 tasks 字段", type: "invalid_request" } } };
      const saved = await store.updateJSON("schedule.json", { tasks: [], scheduler: {} }, (latest) => {
        const base = latest && typeof latest === "object" ? latest : { tasks: [] };
        const mergedTasks = Array.isArray(base.tasks) ? [...base.tasks] : [];
        for (const t of cur.tasks) { const i = mergedTasks.findIndex((x) => x.key === t.key); if (i >= 0) mergedTasks[i] = t; else mergedTasks.push(t); }
        return { ...base, tasks: mergedTasks, scheduler: { ...(base.scheduler || {}), ...cur.scheduler } };
      });
      return { body: { ok: true, tasks: saved.tasks, scheduler: saved.scheduler } };
    },

    async runTask({ body }) {
      const key = String(body?.action || body?.key || body?.task || "").trim();
      if (!key) return { status: 400, body: { ok: false, error: { message: "缺少 action/key 任务标识", type: "invalid_request" } } };
      let ok = true, summary = "";
      if (key === "refresh" || key === "quota" || key === "quota_refresh") {
        await adapter.refreshQuotas({ force: true }); summary = "已刷新本地账号上游连通状态";
      } else if (key.startsWith("http:") || (await adapter.getSchedule()).tasks?.find((t) => t.key === key)?.url) {
        const t = (await adapter.getSchedule()).tasks.find((x) => x.key === key);
        const url = String(t?.url || key);
        try { const r = await httpJson(url, { method: "POST", body: {}, timeoutMs: 15000 }); ok = r.status >= 200 && r.status < 300; summary = `HTTP ${r.status}`; }
        catch (e) { ok = false; summary = e.message; }
      } else {
        // 本地通用任务：立即执行一次模型目录同步或额度刷新
        const r = await adapter.refreshQuotas({ force: true });
        summary = `已执行本地任务 ${key}（刷新 ${r.refreshed || 0} 个上游账号）`;
      }
      const runAt = isoNow();
      const saved = await store.updateJSON("schedule.json", { tasks: [], scheduler: {} }, (latest) => {
        const obj = latest && typeof latest === "object" ? latest : { tasks: [] };
        obj.tasks = Array.isArray(obj.tasks) ? obj.tasks : [];
        let lt = obj.tasks.find((x) => x.key === key);
        if (lt) { lt.last_ok = ok; lt.last_result = summary; lt.last_run_at = runAt; lt.ran_today = true; }
        return obj;
      });
      const t = (saved.tasks || []).find((x) => x.key === key);
      return { body: { ok, summary, task: t || { key, last_result: summary } } };
    },

    async startTaskScheduler() {
      const timer = setInterval(async () => {
        try {
          const sc = await adapter.getSchedule();
          if (!sc.scheduler?.enabled || !Array.isArray(sc.tasks)) return;
          const now = new Date();
          const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
          for (const t of sc.tasks) {
            if (!t.enabled || !Array.isArray(t.times) || !t.times.includes(hhmm)) continue;
            const lastMin = String(t.last_run_at || "").slice(0, 16);
            const curIso = now.toISOString().slice(0, 16);
            if (lastMin === curIso) continue;
            await store.updateJSON("schedule.json", { tasks: [] }, (latest) => {
              const obj = latest && typeof latest === "object" ? latest : { tasks: [] };
              const lt = (obj.tasks || []).find((x) => x.key === t.key);
              if (lt) lt.last_run_at = now.toISOString();
              return obj;
            });
            await adapter.runTask({ body: { action: t.key } }).catch(() => {});
          }
        } catch { /* ignore scheduler tick errors */ }
      }, 20000);
      timer.unref?.();
      return timer;
    },

    async getVersion() {
      return {
        ok: true, currentVersion: String(config.version || "2.4.0"), latestVersion: String(config.version || "2.4.0"), hasUpdate: false,
        releaseNotes: "", releaseUrl: "", repo: "", updateInProgress: false,
        selfUpdate: { enabled: false, canApply: false, canRollback: false, builtinVersion: String(config.version || "2.4.0"), currentVersion: String(config.version || "2.4.0"), reason: "本地自托管控制台不支持在线自更新，请使用模板升级脚本", supervised: false },
      };
    },

    async getPrompts() { return { body: { ok: true, totalCount: 0, items: [] } }; },

    // 供本地网关读取真实启停账号（内部用）
    getInternalAccounts: readAccounts,
    effectiveModelsInternal: effectiveModels,
  };

  return adapter;
}

function normalizeLogLite(l) {
  return { ...l, startedAt: l.startedAt || new Date().toISOString() };
}
