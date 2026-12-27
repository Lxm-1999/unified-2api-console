import os from "node:os";
import { num, numOrNull, parseTimeMs } from "./util.mjs";
import { normalizeLog, publicLog } from "./normalize.mjs";

export { normalizeAccount, normalizeLog } from "./normalize.mjs";

export function totalTokensOf(log) {
  return num(log.inputTokens, 0) + num(log.outputTokens, 0) + num(log.cacheReadTokens, 0);
}

function addToBucket(b, log) {
  b.requests += 1;
  if (log.isError) b.errors += 1;
  b.inputTokens += num(log.inputTokens, 0);
  b.outputTokens += num(log.outputTokens, 0);
  b.cacheReadTokens += num(log.cacheReadTokens, 0);
  b.credit += num(log.credit, 0);
}

function dist(logs, keyFn, creditToo = false) {
  const map = new Map();
  for (const log of logs) {
    let name = String(keyFn(log) || "").trim();
    // 空密钥/空 IP/空模型归入「未归属」桶，保证各维度合计与 totals.requests 完全一致
    if (!name) name = "未归属";
    let row = map.get(name);
    if (!row) {
      row = { name, requests: 0, tokens: 0, totalTokens: 0 };
      if (creditToo) row.credit = 0;
      map.set(name, row);
    }
    row.requests += 1;
    const tk = totalTokensOf(log);
    row.tokens += tk;
    row.totalTokens += tk;
    if (creditToo) row.credit += num(log.credit, 0);
  }
  return [...map.values()].sort((a, b) => b.tokens - a.tokens);
}

function toArrayByAccount(v) {
  if (Array.isArray(v)) return v.map((x) => typeof x === "string" ? { name: x, requests: 0, tokens: 0 } : x);
  if (v && typeof v === "object") {
    return Object.entries(v).map(([name, val]) => {
      if (typeof val === "number") return { name, requests: val, tokens: 0, totalTokens: 0 };
      return { name, ...(val && typeof val === "object" ? val : {}) };
    });
  }
  return [];
}

export function computeUsage({ logs = [], accounts = [], settings = {}, groups = [], startedAtMs = Date.now(), uptimeSeconds = 0 }) {
  const normLogs = logs.map((l) => (l && l._t ? l : normalizeLog(l)));
  const totals = {
    requests: normLogs.length,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    freshRuns: 0, warmIncrementalHits: 0, parkedToolResumes: 0,
  };
  const byAccount = {};
  const byModel = {};
  for (const log of normLogs) {
    totals.inputTokens += num(log.inputTokens, 0);
    totals.outputTokens += num(log.outputTokens, 0);
    totals.cacheReadTokens += num(log.cacheReadTokens, 0);
    totals.cacheWriteTokens += num(log.cacheWriteTokens, 0);
    totals.reasoningTokens += num(log.reasoningTokens, 0);
    const tk = totalTokensOf(log);
    const accKey = log.accountLabel || log.slotId || log.maskedKey || "-";
    const modelKey = log.requestedModel || "-";
    if (!byAccount[accKey]) byAccount[accKey] = { requests: 0, tokens: 0, totalTokens: 0 };
    byAccount[accKey].requests += 1; byAccount[accKey].tokens += tk; byAccount[accKey].totalTokens += tk;
    if (!byModel[modelKey]) byModel[modelKey] = { requests: 0, tokens: 0, totalTokens: 0 };
    byModel[modelKey].requests += 1; byModel[modelKey].tokens += tk; byModel[modelKey].totalTokens += tk;
  }
  const denom = totals.inputTokens + totals.cacheReadTokens;
  const cacheHitRatePercent = denom > 0 ? (totals.cacheReadTokens / denom) * 100 : 0;
  const gatewaySessionUsage = {
    startedAt: new Date(startedAtMs).toISOString(),
    uptimeSeconds,
    totals, byAccount, byModel, cacheHitRatePercent,
  };
  return {
    object: "list",
    startedAt: gatewaySessionUsage.startedAt,
    uptimeSeconds,
    totals, byAccount, byModel, cacheHitRatePercent,
    settings: { lbStrategy: settings.lbStrategy || "quota-first" },
    runtime: { standbyWs: 0, warmIdleSessions: 0, warmIncrementalSessions: 0, parkedToolSessions: 0 },
    groups,
    keyPool: accounts,
    accounts,
    affinities: [],
    gatewaySessionUsage,
  };
}

export function computeOverview({ range = "today", logs = [], accounts = [], groups = [], startedAtMs = Date.now() }) {
  const now = Date.now();
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const m0 = midnight.getTime();
  let since, bucketMs, buckets;
  if (range === "7d") { since = m0 - 6 * 86400000; bucketMs = 86400000; buckets = 7; }
  else if (range === "30d") { since = m0 - 29 * 86400000; bucketMs = 86400000; buckets = 30; }
  else { since = m0; bucketMs = 4 * 3600000; buckets = 6; }

  const normLogs = logs.map((l) => (l && l._t ? l : normalizeLog(l)));
  const inRangeAll = normLogs.filter((l) => Number.isFinite(l._t) && l._t >= since).sort((a, b) => b._t - a._t);
  // 聚合统计只算已完成请求（排除正在生成中的 running 请求），recent 展示保留全部最新请求（含运行中）
  const inRange = inRangeAll.filter((l) => l.status !== "running");
  let earliestLogAt = 0;
  for (const l of normLogs) {
    if (Number.isFinite(l._t) && (earliestLogAt === 0 || l._t < earliestLogAt)) earliestLogAt = l._t;
  }
  const totals = {
    requests: inRange.length, errors: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0,
    credit: 0, cacheHitRatePercent: 0,
  };
  for (const log of inRange) {
    if (log.isError) totals.errors += 1;
    totals.inputTokens += num(log.inputTokens, 0);
    totals.outputTokens += num(log.outputTokens, 0);
    totals.cacheReadTokens += num(log.cacheReadTokens, 0);
    totals.totalTokens += totalTokensOf(log);
    totals.credit += num(log.credit, 0);
  }
  const denom = totals.inputTokens + totals.cacheReadTokens;
  totals.cacheHitRatePercent = denom > 0 ? (totals.cacheReadTokens / denom) * 100 : 0;

  const trend = [];
  for (let i = 0; i < buckets; i += 1) {
    const t = since + i * bucketMs;
    const b = { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, credit: 0 };
    for (const log of inRange) if (log._t >= t && log._t < t + bucketMs) addToBucket(b, log);
    trend.push({ t, ...b });
  }

  const byAccount = dist(inRange, (l) => l.accountLabel || l.slotId);
  const byAccountCredit = (() => {
    const map = new Map();
    for (const log of inRange) {
      const name = String(log.accountLabel || log.slotId || "未归属") || "未归属";
      if (!map.has(name)) map.set(name, { name, credit: 0, requests: 0, tokens: 0, totalTokens: 0 });
      const row = map.get(name);
      row.credit += num(log.credit, 0);
      row.requests += 1;
      row.tokens += totalTokensOf(log);
      row.totalTokens += totalTokensOf(log);
    }
    const all = [...map.values()].sort((a, b) => b.credit - a.credit);
    const totalCredit = all.reduce((s, r) => s + r.credit, 0);
    if (totalCredit <= 0) return [];
    // 保留所有有请求的账号（含 credit=0 的免费请求账号），保证 requests 合计与 byAccount 完全一致
    for (const r of all) r.credit = Math.round(r.credit * 100) / 100;
    return all;
  })();

  const recent = inRangeAll.slice(0, 10).map((log) => {
    const record = publicLog(log);
    return {
      at: log._t || 0,
      account: log.accountLabel || log.slotId || "",
      client: log.client || "",
      model: log.requestedModel || "",
      key: log.clientKeyName || "未归属",
      ip: log.clientIp || "未归属",
      status: num(log.httpStatus, 200),
      ok: log.status !== "running" && !log.isError,
      state: log.status,
      durationMs: num(log.durationMs, 0),
      ttftMs: num(log.ttftMs, num(log.durationMs, 0)),
      inputTokens: num(log.inputTokens, 0),
      outputTokens: num(log.outputTokens, 0),
      cacheReadTokens: num(log.cacheReadTokens, 0),
      toolCount: numOrNull(log.toolCount),
      traceId: log.id,
      traceAvailable: true,
      record,
    };
  });

  const mem = process.memoryUsage();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const runtimeMemory = {
    rssMb: mem.rss / 1048576, heapUsedMb: mem.heapUsed / 1048576, heapTotalMb: mem.heapTotal / 1048576,
    externalMb: mem.external / 1048576, arrayBuffersMb: mem.arrayBuffers / 1048576,
    totalSystemMb: totalMem / 1048576, memPercent: ((totalMem - freeMem) / totalMem) * 100,
    cpuPercent: 0, uptimeSeconds: Math.round((Date.now() - startedAtMs) / 1000),
  };
  const todayKey = new Date(now).toLocaleDateString("sv-SE");
  let creditUsedToday = 0;
  for (const log of normLogs) {
    if (Number.isFinite(log._t) && new Date(log._t).toLocaleDateString("sv-SE") === todayKey) creditUsedToday += num(log.credit, 0);
  }
  return {
    object: "overview", range, since, bucketHours: bucketMs / 3600000,
    earliestLogAt,
    totals, trend,
    byModel: dist(inRange, (l) => l.requestedModel),
    byRoutedModel: dist(inRange, (l) => l.resolvedModel),
    byAccount, byAccountCredit,
    byKey: dist(inRange, (l) => l.clientKeyName),
    byIp: dist(inRange, (l) => l.clientIp),
    recent,
    runtime: { standbyWs: 0, warmIdleSessions: 0, warmIncrementalSessions: 0, parkedToolSessions: 0 },
    runtimeMemory,
    upstreamAnomalies: { windowHours: 24, totals: {}, last1h: {}, last24h: {}, details: {} },
    ipRecorded: true, groups, keyPool: accounts, accounts,
    creditToday: { used: creditUsedToday, date: todayKey },
  };
}

// 原生后端总览响应兼容层：只补齐缺失的派生字段/可空字段，不改原生数据值。
export function normalizeOverviewShape(data, logs = []) {
  if (!data || typeof data !== "object") return data;
  const now = Date.now();
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  const range = String(data.range || "today");
  const out = { ...data };
  out.object = typeof out.object === "string" ? out.object : "overview";
  out.range = range;
  if (typeof out.since !== "number") out.since = midnight.getTime();
  if (typeof out.bucketHours !== "number") out.bucketHours = range === "7d" ? 24 : (range === "30d" ? 24 : 4);
  if (typeof out.earliestLogAt !== "number") {
    let minT = 0;
    for (const l of Array.isArray(logs) ? logs : []) {
      const lt = Number(l?._t ?? l?.at);
      const ms = Number.isFinite(lt) && lt > 0 ? lt : parseTimeMs(l?.startedAt);
      if (Number.isFinite(ms) && (minT === 0 || ms < minT)) minT = ms;
    }
    out.earliestLogAt = minT;
  }

  const t0 = data.totals && typeof data.totals === "object" ? data.totals : {};
  out.totals = {
    ...t0,
    requests: num(t0.requests, 0), errors: num(t0.errors, 0),
    inputTokens: num(t0.inputTokens, 0), outputTokens: num(t0.outputTokens, 0),
    cacheReadTokens: num(t0.cacheReadTokens, 0), totalTokens: num(t0.totalTokens ?? t0.tokens, 0),
    credit: num(t0.credit ?? t0.credits, 0), cacheHitRatePercent: num(t0.cacheHitRatePercent, 0),
  };
  out.byAccount = toArrayByAccount(out.byAccount);
  out.trend = Array.isArray(out.trend) ? out.trend.map((b) => ({ ...b, t: num(b.t, 0), credit: num(b.credit, 0), errors: num(b.errors, 0), inputTokens: num(b.inputTokens, 0), outputTokens: num(b.outputTokens, 0), cacheReadTokens: num(b.cacheReadTokens, 0), requests: num(b.requests, 0) })) : [];
  if (!Array.isArray(out.byAccountCredit)) {
    const withCredit = out.byAccount.filter((r) => Number(r.credit) > 0).map((r) => ({ name: String(r.name || ""), credit: Number(r.credit || 0), requests: Number(r.requests || 0), tokens: Number(r.tokens || r.totalTokens || 0), totalTokens: Number(r.totalTokens || r.tokens || 0) }));
    out.byAccountCredit = withCredit;
  }
  out.byModel = Array.isArray(out.byModel) ? out.byModel : (out.byModel && typeof out.byModel === "object" ? Object.entries(out.byModel).map(([name, v]) => ({ name, requests: num(typeof v === "object" ? v?.requests : v, 0), tokens: num(typeof v === "object" ? v?.tokens : 0, 0) })) : []);
  out.byRoutedModel = Array.isArray(out.byRoutedModel) ? out.byRoutedModel : [];
  out.byKey = Array.isArray(out.byKey) ? out.byKey : [];
  out.byIp = Array.isArray(out.byIp) ? out.byIp : [];
  out.recent = (Array.isArray(out.recent) ? out.recent : []).map((r) => {
    const atMs = typeof r.at === "number" && r.at > 0 ? r.at : (parseTimeMs(r.at ?? r.startedAt) || now);
    const st = Number(r.status ?? r.httpStatus ?? (r.ok === false ? 500 : 200));
    return {
      ...r,
      at: atMs,
      account: String(r.account || r.accountLabel || ""), client: String(r.client || ""), model: String(r.model || r.requestedModel || ""),
      key: String(r.key || r.clientKeyName || ""), ip: String(r.ip || r.clientIp || ""),
      durationMs: num(r.durationMs, 0), ttftMs: num(r.ttftMs, num(r.durationMs, 0)),
      inputTokens: num(r.inputTokens, 0), outputTokens: num(r.outputTokens, 0), cacheReadTokens: num(r.cacheReadTokens, 0),
      status: st, ok: r.ok !== undefined ? !!r.ok : st < 400,
      ...(r.traceId ? { traceId: String(r.traceId) } : {}), ...(typeof r.traceAvailable === "boolean" ? { traceAvailable: r.traceAvailable } : {}),
    };
  });
  const rt = out.runtime && typeof out.runtime === "object" ? out.runtime : {};
  out.runtime = { ...rt, standbyWs: num(rt.standbyWs, 0), warmIdleSessions: num(rt.warmIdleSessions, 0), warmIncrementalSessions: num(rt.warmIncrementalSessions, 0), parkedToolSessions: num(rt.parkedToolSessions, 0) };
  const rm = out.runtimeMemory && typeof out.runtimeMemory === "object" ? out.runtimeMemory : {};
  out.runtimeMemory = {
    ...rm,
    rssMb: num(rm.rssMb, 0), heapUsedMb: num(rm.heapUsedMb, 0), heapTotalMb: num(rm.heapTotalMb, 0),
    externalMb: num(rm.externalMb, 0), arrayBuffersMb: num(rm.arrayBuffersMb, 0), totalSystemMb: num(rm.totalSystemMb, 0),
    memPercent: num(rm.memPercent, 0), cpuPercent: num(rm.cpuPercent, 0), uptimeSeconds: num(rm.uptimeSeconds, 0),
  };
  const ua = out.upstreamAnomalies && typeof out.upstreamAnomalies === "object" ? out.upstreamAnomalies : {};
  out.upstreamAnomalies = { ...ua, windowHours: num(ua.windowHours, 24), totals: ua.totals && typeof ua.totals === "object" ? ua.totals : {}, last1h: ua.last1h && typeof ua.last1h === "object" ? ua.last1h : {}, last24h: ua.last24h && typeof ua.last24h === "object" ? ua.last24h : {}, details: ua.details && typeof ua.details === "object" ? ua.details : {} };
  out.ipRecorded = out.ipRecorded !== undefined ? !!out.ipRecorded : true;
  out.groups = Array.isArray(out.groups) ? out.groups : [];
  out.keyPool = Array.isArray(out.keyPool) ? out.keyPool.map((a, i) => {
    const { proxyUrl, apiKey, token, ...rest } = a || {};
    return { ...rest, slotId: String(rest.slotId || `slot_${i}`), label: String(rest.label || rest.name || rest.slotId || `账号${i + 1}`), enabled: rest.enabled !== false, healthy: rest.healthy !== false };
  }) : [];
  if (!out.creditToday) out.creditToday = { used: 0, date: new Date().toLocaleDateString("sv-SE") };
  return out;
}
