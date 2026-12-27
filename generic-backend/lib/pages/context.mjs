// 六大页面共享上下文：聚合查询、真实状态回读快照、设置视图规范、额度自动同步定时器。
// 页面模块只实现自己页面的路由，不直接碰其他页面的职责。
import { num, numOrNull, isoNow, maskToken, stripSecrets } from "../util.mjs";
import { normalizeAccount, normalizeModel, normalizeLog, publicAccount, keyPoolView } from "../normalize.mjs";

export const LB_ENUM = new Set(["quota-aware", "quota-first", "least-busy", "round-robin"]);
export function normLb(v) {
  const s = String(v || "quota-aware");
  if (s === "credits") return "quota-first";
  if (s === "lru") return "round-robin";
  return LB_ENUM.has(s) ? s : "quota-aware";
}

export function unwrap(r, defaultStatus = 200) {
  if (r === null || r === undefined) return { status: defaultStatus, body: { ok: true } };
  if (typeof r.status === "number" && ("body" in r)) return { status: r.status, body: r.body, ...(r.headers ? { headers: r.headers } : {}) };
  if (typeof r === "object" && "body" in r && Object.keys(r).every((k) => ["body", "status", "headers"].includes(k))) return { status: r.status || defaultStatus, body: r.body, headers: r.headers };
  return { status: defaultStatus, body: r };
}

export function createPageContext({ rootDir, config, store, getAdapter, localGateway = null }) {
  const startedAtMs = Date.now();
  let lastLogsNormalized = [];
  const lsWithMeta = () => {
    const raw = store.readJSON("quota-sync.json", {}) || {};
    return {
      intervalMinutes: num(raw.intervalMinutes, 0), running: !!raw.running,
      lastRunAt: raw.lastRunAt ?? null, completedAt: raw.completedAt ?? null,
      total: num(raw.total, 0), done: num(raw.done, 0), lastError: raw.lastError || "",
    };
  };
  const saveQs = (v) => store.writeJSON("quota-sync.json", v);

  async function safeAdapterLogs(adapter, limitRows = 50000) {
    if (!adapter || typeof adapter.getLogsRaw !== "function") return [];
    const raw = await adapter.getLogsRaw({ limit: limitRows });
    const arr = Array.isArray(raw) ? raw : [];
    const norm = arr.map((r) => (r && r._t ? r : normalizeLog(r)));
    norm.sort((a, b) => (b._t || 0) - (a._t || 0));
    lastLogsNormalized = norm;
    return norm;
  }

  async function safeAccounts(adapter, opts = {}) {
    const q = await adapter.getQuota(opts);
    let all = q.allAccounts;
    if (!Array.isArray(all)) {
      const byId = new Map();
      for (const a of [...(q.keyPool || []), ...(q.accounts || [])]) {
        const na = normalizeAccount(a, byId.size);
        if (!byId.has(na.slotId)) byId.set(na.slotId, a);
      }
      all = [...byId.values()];
    }
    const allNorm = all.map((a, i) => normalizeAccount(a, i));
    const lb = q.lbStrategy || "quota-first";
    return { all: allNorm, lb, extra: q };
  }

  async function keyViews(adapter, logs) {
    if (!adapter || typeof adapter.listClientKeys !== "function") return [];
    const raw = await adapter.listClientKeys();
    const arr = Array.isArray(raw) ? raw : (Array.isArray(raw?.clientKeys) ? raw.clientKeys : []);
    return arr.map((k) => {
      let stats = k.stats && typeof k.stats === "object" ? { requests: num(k.stats.requests), inputTokens: num(k.stats.inputTokens), outputTokens: num(k.stats.outputTokens), ...(k.stats.lastUsedAt ? { lastUsedAt: k.stats.lastUsedAt } : {}) } : null;
      if (!stats) {
        stats = { requests: 0, inputTokens: 0, outputTokens: 0 };
        let lastMs = 0;
        for (const l of logs || []) {
          const match = (l.clientKeyId && k.id && l.clientKeyId === k.id) || (k.name && l.clientKeyName === k.name);
          if (!match) continue;
          stats.requests++; stats.inputTokens += num(l.inputTokens); stats.outputTokens += num(l.outputTokens);
          if ((l._t || 0) > lastMs) lastMs = l._t || 0;
        }
        if (lastMs) stats.lastUsedAt = isoNow(lastMs);
      }
      const expMs = k.expiresAt ? Date.parse(k.expiresAt) : NaN;
      const isExpired = typeof k.isExpired === "boolean" ? k.isExpired : (Number.isFinite(expMs) && expMs < Date.now());
      const view = {
        id: String(k.id), name: String(k.name || "密钥"),
        maskedToken: String(k.maskedToken || (k.token ? maskToken(k.token) : "****")),
        enabled: k.enabled !== false && k.revoked !== true,
        allowAllModels: k.allowAllModels !== false,
        allowedModels: Array.isArray(k.allowedModels) ? k.allowedModels.map(String) : [],
        accountGroup: k.accountGroup != null ? String(k.accountGroup) : null,
        maxRequests: numOrNull(k.maxRequests), maxConcurrent: numOrNull(k.maxConcurrent), perIpMaxConcurrent: numOrNull(k.perIpMaxConcurrent),
        expiresAt: k.expiresAt != null ? String(k.expiresAt) : null,
        isExpired: !!isExpired,
        isQuotaExhausted: k.maxRequests != null ? stats.requests >= Number(k.maxRequests) : !!k.isQuotaExhausted,
        createdAt: typeof k.createdAt === "number" ? isoNow(k.createdAt) : String(k.createdAt || isoNow()),
        source: String(k.source || adapter.kind || "adapter"),
        stats: { requests: num(stats.requests), inputTokens: num(stats.inputTokens), outputTokens: num(stats.outputTokens), ...(stats.lastUsedAt ? { lastUsedAt: stats.lastUsedAt } : {}) },
      };
      return stripSecrets(view);
    });
  }

  async function groupSummaries(adapter, accounts, clientKeys) {
    const defined = new Set(typeof adapter.listGroupNames === "function" ? await adapter.listGroupNames() : []);
    const names = new Set(defined);
    for (const a of accounts || []) if (a.group) names.add(String(a.group));
    for (const k of clientKeys || []) if (k.accountGroup) names.add(String(k.accountGroup));
    return [...names].filter(Boolean).map((name) => ({
      name,
      defined: defined.has(name),
      totalAccounts: (accounts || []).filter((a) => (a.group ?? null) === name).length,
      enabledAccounts: (accounts || []).filter((a) => (a.group ?? null) === name && a.enabled !== false).length,
      healthyAccounts: (accounts || []).filter((a) => (a.group ?? null) === name && a.healthy !== false).length,
      boundKeys: (clientKeys || []).filter((k) => k.accountGroup === name).length,
    }));
  }

  async function withPoolSnapshot(adapter, baseBody, { includeKeys = false } = {}) {
    const out = (baseBody && typeof baseBody === "object") ? { ...baseBody } : { ok: true };
    try {
      const { all } = await safeAccounts(adapter);
      const logs = await safeAdapterLogs(adapter, 2000).catch(() => []);
      const keys = await keyViews(adapter, logs).catch(() => []);
      const groups = await groupSummaries(adapter, all, keys);
      out.groups = groups;
      out.keyPool = keyPoolView(all);
      if (out.slot) out.slot = publicAccount(normalizeAccount(out.slot));
      if (includeKeys) {
        out.clientKeys = keys;
        if (!out.key) {
          if (out.createdKeyId) out.key = keys.find((k) => k.id === out.createdKeyId) || null;
        } else {
          const id = out.key.id || out.createdKeyId;
          const fresh = keys.find((k) => k.id === id);
          if (fresh) out.key = fresh;
        }
      }
    } catch (e) {
      out.snapshotError = e.message || String(e);
    }
    return out;
  }

  function settingsView(raw) {
    const s = stripSecrets(raw && typeof raw === "object" ? raw : {});
    return {
      ...s,
      lbStrategy: normLb(s.lbStrategy),
      maxInflightPerSlot: num(s.maxInflightPerSlot, 0),
      egressProxyMode: s.egressProxyMode === "manual" ? "manual" : "system",
      egressProxyUrl: typeof s.egressProxyUrl === "string" ? s.egressProxyUrl : "",
      sessionAffinityEnabled: s.sessionAffinityEnabled !== false,
    };
  }

  let qsTimer = null;
  async function runQuotaRefresh(forceAll = true) {
    const cur = lsWithMeta();
    if (cur.running) return cur;
    const adapter = getAdapter();
    const next = { ...cur, running: true, lastRunAt: Date.now(), lastError: "", done: 0 };
    try { const a = await safeAccounts(adapter); next.total = a.all.length; } catch { next.total = 0; }
    saveQs(next);
    try {
      if (adapter.refreshQuotas) await adapter.refreshQuotas({ force: true });
      else await adapter.getQuota({ force: true, query: new URLSearchParams("force=1") });
      const done = { ...lsWithMeta(), running: false, done: next.total, completedAt: Date.now(), lastError: "" };
      saveQs(done);
      return done;
    } catch (e) {
      const failed = { ...lsWithMeta(), running: false, completedAt: Date.now(), lastError: e.message || String(e) };
      saveQs(failed);
      return failed;
    }
  }
  function restartQsTimer() {
    if (qsTimer) { clearInterval(qsTimer); qsTimer = null; }
    const min = lsWithMeta().intervalMinutes;
    if (min > 0) {
      qsTimer = setInterval(() => { runQuotaRefresh(true).catch(() => {}); }, Math.max(1, min) * 60000);
      qsTimer.unref?.();
    }
  }
  restartQsTimer();

  return {
    rootDir, config, store, getAdapter, localGateway, startedAtMs,
    lsWithMeta, saveQs, safeAdapterLogs, safeAccounts, keyViews, groupSummaries, withPoolSnapshot, settingsView, runQuotaRefresh, restartQsTimer,
    getLastLogsNormalized: () => lastLogsNormalized,
  };
}
