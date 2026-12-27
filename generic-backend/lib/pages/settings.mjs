// 第六页 · 设置（hash #/settings，tab routing）：出口代理/通用设置、计划任务、会话粘性、提示词、版本与更新、代理订阅。
// 客户端契约接口（/api/client-drift*）在 server.mjs 统一入口处理（与三模式共用，见 lib/client-contract.mjs）。
import { num, isoNow, validProxyUrl, randomHex } from "../util.mjs";
import { maskUrl } from "../normalize.mjs";
import { unwrap } from "./context.mjs";
import { parseSubscriptionContent, probeNodes, fetchSubscription } from "../subscriptions.mjs";

export async function handleSettings(ctx, { method, path: p, body }) {
  const { getAdapter, config, settingsView } = ctx;
  const adapter = getAdapter();
  const m = String(method || "GET").toUpperCase();

  if (p === "/v1/admin/settings" && m === "GET") {
    return { ok: true, settings: settingsView(await adapter.getSettings()) };
  }
  if (p === "/v1/admin/settings" && m === "POST") {
    if (!adapter.updateSettings) return { status: 501, body: { ok: false, error: { message: "当前适配器不支持写设置", type: "not_supported" } } };
    const r = unwrap(await adapter.updateSettings({ body }));
    if (r.status >= 400) return r;
    const fresh = settingsView(await adapter.getSettings());
    return { ok: true, settings: fresh };
  }
  if (p === "/v1/admin/tasks/schedule" && m === "GET") {
    if (!adapter.getSchedule) return { ok: true, tasks: [], scheduler: { enabled: false, running: false, last_tick: "", last_error: "" } };
    const r = unwrap(await adapter.getSchedule());
    const b = r.body || {};
    return { ok: true, tasks: Array.isArray(b.tasks) ? b.tasks : [], scheduler: b.scheduler && typeof b.scheduler === "object" ? b.scheduler : { enabled: true, running: true } };
  }
  if (p === "/v1/admin/tasks/schedule" && m === "POST") {
    if (!adapter.saveSchedule) return { status: 501, body: { ok: false, error: { message: "当前适配器不支持计划任务配置", type: "not_supported" } } };
    const r = unwrap(await adapter.saveSchedule({ body }));
    if (r.status >= 400) return r;
    const fresh = unwrap(await adapter.getSchedule()).body;
    return { ok: true, tasks: fresh.tasks || [], scheduler: fresh.scheduler || { enabled: true, running: true } };
  }
  if (p === "/v1/admin/tasks/run" && m === "POST") {
    if (!adapter.runTask) return { status: 501, body: { ok: false, error: { message: "当前适配器不支持立即执行任务", type: "not_supported" } } };
    return unwrap(await adapter.runTask({ body }));
  }
  if (p === "/v1/admin/affinity/clear" && m === "POST") {
    if (!adapter.clearAffinity) return { status: 501, body: { ok: false, error: { message: "当前适配器不支持清理会话粘性", type: "not_supported" } } };
    return unwrap(await adapter.clearAffinity({ body }));
  }
  if (p === "/v1/admin/prompts" && m === "GET") {
    if (adapter.getPrompts) return unwrap(await adapter.getPrompts());
    return { ok: true, totalCount: 0, items: [] };
  }
  if (p === "/v1/admin/version" && m === "GET") {
    if (adapter.getVersion) return unwrap(await adapter.getVersion());
    return { ok: true, currentVersion: String(config.version || "2.4.0"), latestVersion: String(config.version || "2.4.0"), hasUpdate: false };
  }
  if ((p === "/v1/admin/update/apply" && m === "POST") || (p === "/v1/admin/update/rollback" && m === "POST")) {
    const fn = p.endsWith("apply") ? adapter.updateApply : adapter.updateRollback;
    if (!fn) return { status: 501, body: { ok: false, error: { message: "当前项目不支持控制台在线自更新（请按项目自身发布方式升级）", type: "self_update_not_supported" } } };
    return unwrap(await fn({ body }));
  }

  // 代理订阅（设置页出口代理第二分组）
  if (p.startsWith("/v1/admin/proxy/subscriptions")) {
    const r = await handleProxySubs(ctx, m, p, body, adapter);
    if (r !== undefined && r !== null) return r;
  }
  return undefined;
}

// ---------- 代理订阅（真实拉取/解析/协议握手探活；apply/clear 走真实账号代理写入） ----------
function publicNode(n) {
  const out = {
    id: String(n.id), name: String(n.name || n.host), protocol: String(n.protocol || "http"),
    host: String(n.host || ""), port: num(n.port, 0), maskedUrl: String(n.maskedUrl || ""),
  };
  if (typeof n.healthy === "boolean") out.healthy = n.healthy;
  if (typeof n.latencyMs === "number" && Number.isFinite(n.latencyMs)) out.latencyMs = n.latencyMs;
  if (n.checkedAt) out.checkedAt = String(n.checkedAt);
  if (n.healthError) out.healthError = String(n.healthError);
  return out;
}
function maskSubUrl(u) { return u ? maskUrl(u) : ""; }
function publicSub(sub) {
  const nodes = Array.isArray(sub.nodes) ? sub.nodes : [];
  return {
    id: String(sub.id), name: String(sub.name || "订阅"), maskedUrl: String(sub.maskedUrl || ""),
    nodeCount: nodes.length,
    healthyCount: nodes.filter((n) => n.healthy === true).length,
    unhealthyCount: nodes.filter((n) => n.healthy === false).length,
    unprobedCount: nodes.filter((n) => n.healthy !== true && n.healthy !== false).length,
    skippedCount: Array.isArray(sub.skipped) ? sub.skipped.length : 0,
    nodes: nodes.map(publicNode),
    skipped: Array.isArray(sub.skipped) ? sub.skipped.map((s) => ({ line: String(s.line || s.name || "").slice(0, 80), reason: String(s.reason || s.error || "跳过") })) : [],
    createdAt: String(sub.createdAt || isoNow()), updatedAt: String(sub.updatedAt || isoNow()),
    ...(sub.lastProbedAt ? { lastProbedAt: String(sub.lastProbedAt) } : {}),
    ...(sub.lastError ? { lastError: String(sub.lastError) } : {}),
  };
}

// ---------- 订阅全局配置与跨订阅分配核心（与 Go 版 contract_settings.go 同构） ----------
const SUB_PREFS_FILE = "proxy-sub-prefs.json";
const SUB_DEFAULT_PREFS = { autoAssign: false, maxPerNode: 3, refreshMinutes: 30 };

function readSubPrefs(store) {
  const raw = store.readJSON(SUB_PREFS_FILE, {}) || {};
  const autoAssign = typeof raw.autoAssign === "boolean" ? raw.autoAssign : SUB_DEFAULT_PREFS.autoAssign;
  const maxPerNode = Number.isInteger(raw.maxPerNode) && raw.maxPerNode >= 1 && raw.maxPerNode <= 100 ? raw.maxPerNode : SUB_DEFAULT_PREFS.maxPerNode;
  const refreshMinutes = Number.isInteger(raw.refreshMinutes) && raw.refreshMinutes >= 0 && raw.refreshMinutes <= 1440 ? raw.refreshMinutes : SUB_DEFAULT_PREFS.refreshMinutes;
  return { autoAssign, maxPerNode, refreshMinutes };
}

function writeSubPrefs(store, prefs) {
  store.writeJSON(SUB_PREFS_FILE, prefs);
}

function subListBodyWithPrefs(store, subs) {
  const prefs = readSubPrefs(store);
  return { ok: true, subscriptions: subs.map(publicSub), autoRefreshMinutes: prefs.refreshMinutes, maxPerNode: prefs.maxPerNode, autoAssign: prefs.autoAssign };
}

function subNodeLatency(n) {
  return typeof n.latencyMs === "number" && Number.isFinite(n.latencyMs) && n.latencyMs > 0 ? n.latencyMs : 0x3fffffff;
}

function subSortByLatency(nodes) {
  return [...nodes].sort((a, b) => subNodeLatency(a) - subNodeLatency(b)); // Array.prototype.sort 稳定
}

function subCollectAllNodes(subs) {
  const seen = new Set();
  const out = [];
  for (const sub of subs) {
    for (const n of sub.nodes || []) {
      if (!n.url || seen.has(n.url)) continue;
      seen.add(n.url);
      out.push(n);
    }
  }
  return out;
}

async function subSetAccountProxy(adapter, slotId, proxyUrl) {
  if (adapter.applyProxyAssignment) {
    const r = await adapter.applyProxyAssignment(slotId, proxyUrl);
    if (r && r.status >= 400) throw Object.assign(new Error(r.body?.error?.message || "下发代理失败"), { status: r.status });
    return;
  }
  if (adapter.capabilities?.proxyAssign === false || typeof adapter.updateAccount !== "function") {
    throw Object.assign(new Error("当前项目引擎/适配层不支持按账号设置代理 URL（apply 不会只改本地显示）"), { status: 501, type: "not_supported" });
  }
  const r = unwrap(await adapter.updateAccount(slotId, { body: { proxyUrl } }));
  if (r.status >= 400) {
    const msg = r.body?.error?.message || `设置代理返回 HTTP ${r.status}`;
    throw Object.assign(new Error(msg), { status: r.status, type: "proxy_apply_failed" });
  }
}

// 与 Go applyProxyTargets 完全同构：目标外账号已占名额先扣除 → 最快优先循环填仍有名额的节点 → 超容量溢出账号若带受管节点代理则清掉 → 更新跟踪表。
async function subApplyTargetsCore({ adapter, targets, allAccounts, nodes, maxPerNode, subs, writeSubs }) {
  const targetSet = new Set(targets.map((a) => a.slotId));
  const used = new Map();
  for (const a of allAccounts) {
    if (targetSet.has(a.slotId)) continue;
    const cur = String(a.proxyUrl || "").trim();
    if (cur) used.set(cur, (used.get(cur) || 0) + 1);
  }
  const rem = nodes.map((n) => Math.max(0, maxPerNode - (used.get(n.url) || 0)));
  const capacity = rem.reduce((x, y) => x + y, 0);
  const overflow = [];
  const assignments = [];
  const failures = [];
  let changed = 0;
  let next = 0;
  const urlToSub = new Map();
  const managedURLs = new Set();
  for (const sub of subs) {
    for (const n of sub.nodes || []) {
      if (!n.url) continue;
      if (!urlToSub.has(n.url)) urlToSub.set(n.url, sub.id);
      managedURLs.add(n.url);
    }
  }
  const perSubTrack = new Map(); // subId -> Map(slotId -> url)
  const writtenIds = new Set();
  for (const a of targets) {
    let chosen = -1;
    for (let step = 0; step < nodes.length; step++) {
      const idx = (next + step) % nodes.length;
      if (rem[idx] > 0) { chosen = idx; break; }
    }
    if (chosen < 0) { overflow.push(a); continue; }
    const node = nodes[chosen];
    const isChanged = String(a.proxyUrl || "").trim() !== node.url;
    try {
      await subSetAccountProxy(adapter, a.slotId, node.url);
    } catch (e) {
      failures.push({ slotId: a.slotId, error: e.message });
      if (e.status === 501) throw e;
      continue;
    }
    rem[chosen]--;
    next = (chosen + 1) % nodes.length;
    writtenIds.add(a.slotId);
    if (isChanged) changed++;
    const sid = urlToSub.get(node.url);
    if (sid) {
      if (!perSubTrack.has(sid)) perSubTrack.set(sid, new Map());
      perSubTrack.get(sid).set(a.slotId, node.url);
    }
    assignments.push({
      slotId: a.slotId, label: a.label || a.slotId, nodeId: node.id, nodeName: node.name,
      latencyMs: node.latencyMs, maskedProxy: node.maskedUrl, changed: isChanged,
    });
  }
  const clearedIds = new Set();
  let clearedOverflow = 0;
  for (const a of overflow) {
    const cur = String(a.proxyUrl || "").trim();
    if (!cur || !managedURLs.has(cur)) continue;
    try {
      await subSetAccountProxy(adapter, a.slotId, "");
      clearedIds.add(a.slotId);
      clearedOverflow++;
    } catch (e) {
      failures.push({ slotId: a.slotId, error: e.message });
      if (e.status === 501) throw e;
    }
  }
  for (const sub of subs) {
    const nextMap = { ...(sub.assignedProxies || {}) };
    for (const k of Object.keys(nextMap)) {
      if (writtenIds.has(k) || clearedIds.has(k)) delete nextMap[k];
    }
    const addMap = perSubTrack.get(sub.id);
    if (addMap) for (const [k, v] of addMap.entries()) nextMap[k] = v;
    sub.assignedProxies = nextMap;
    sub.updatedAt = isoNow();
  }
  writeSubs(subs);
  return { assignments, changed, capacity, unassigned: overflow.length, clearedOverflow, failures };
}

// 清除指定订阅跟踪表命中或当前代理属于订阅节点 URL 的账号代理（不碰手动独立代理）；原地改 subs 跟踪表，由调用方统一 writeSubs。
async function subClearProxiesCore({ adapter, subs, allAccounts, slotFilter }) {
  const assignedSet = new Set();
  const nodeUrls = new Set();
  for (const sub of subs) {
    for (const k of Object.keys(sub.assignedProxies || {})) assignedSet.add(k);
    for (const n of sub.nodes || []) if (n.url) nodeUrls.add(n.url);
  }
  const results = [], failures = [];
  for (const acc of allAccounts) {
    if (slotFilter && !slotFilter.has(acc.slotId)) continue;
    const cur = String(acc.proxyUrl || "").trim();
    if (!assignedSet.has(acc.slotId) && !(cur && nodeUrls.has(cur))) continue;
    try {
      await subSetAccountProxy(adapter, acc.slotId, "");
      results.push({ slotId: acc.slotId, label: acc.label || acc.slotId });
    } catch (e) {
      failures.push({ slotId: acc.slotId, error: e.message });
      if (e.status === 501) throw e;
    }
  }
  const clearedOk = new Set(results.map((r) => r.slotId));
  for (const sub of subs) {
    const nextMap = { ...(sub.assignedProxies || {}) };
    for (const k of Object.keys(nextMap)) if (clearedOk.has(k)) delete nextMap[k];
    sub.assignedProxies = nextMap;
    sub.updatedAt = isoNow();
  }
  return { results, failures };
}

async function subProbeAllCore(subs, probeOpts) {
  for (const sub of subs) {
    try {
      await probeNodes(sub.nodes || [], probeOpts());
      sub.lastProbedAt = isoNow();
      sub.lastError = "";
    } catch (e) {
      sub.lastError = e.message || "探测失败";
    }
    sub.updatedAt = isoNow();
  }
}

async function subRefreshAllCore(subs, probeOpts) {
  let refreshed = 0;
  for (const sub of subs) {
    try {
      if (!sub.url) throw new Error("该订阅无 URL，无法刷新");
      const text = await fetchSubscription(sub.url, { allowPrivate: process.env.ALLOW_PRIVATE_SUB_URL === "1" });
      const parsed = parseSubscriptionContent(text);
      if (!parsed.nodes.length) throw new Error("刷新后订阅无可用节点");
      await probeNodes(parsed.nodes, probeOpts());
      sub.nodes = parsed.nodes; sub.skipped = parsed.skipped; sub.lastProbedAt = isoNow(); sub.lastError = "";
      refreshed++;
    } catch (e) {
      sub.lastError = e.message || "刷新失败"; // 保留旧节点，不用空列表覆盖
    }
    sub.updatedAt = isoNow();
  }
  return refreshed;
}

// 自动分配守护核心：只给「启用且未设置独立代理」的账号补节点（不动手动代理），剩余名额内最快优先轮询。
async function subAutoAssignUnproxiedCore({ adapter, store, safeAccounts, probeOpts }) {
  const prefs = readSubPrefs(store);
  const subs = store.readJSON("proxy-subscriptions.json", []) || [];
  if (!subs.length) return 0;
  const { all } = await safeAccounts(adapter);
  const usedByURL = new Map();
  const targets = [];
  for (const a of all) {
    const cur = String(a.proxyUrl || "").trim();
    if (cur) usedByURL.set(cur, (usedByURL.get(cur) || 0) + 1);
    else if (a.enabled !== false) targets.push(a);
  }
  if (!targets.length) return 0;
  let allNodes = subCollectAllNodes(subs);
  if (allNodes.some((n) => typeof n.healthy !== "boolean")) {
    await subProbeAllCore(subs, probeOpts);
    store.writeJSON("proxy-subscriptions.json", subs);
    allNodes = subCollectAllNodes(subs);
  }
  const healthyNodes = subSortByLatency(allNodes.filter((n) => n.healthy === true));
  if (!healthyNodes.length) return 0;
  const maxPerNode = prefs.maxPerNode;
  const remCap = healthyNodes.map((n) => Math.max(0, maxPerNode - (usedByURL.get(n.url) || 0)));
  const urlToSub = new Map();
  for (const sub of subs) {
    for (const n of sub.nodes || []) if (n.url && !urlToSub.has(n.url)) urlToSub.set(n.url, sub.id);
  }
  const perSubTrack = new Map();
  let assigned = 0, next = 0;
  for (const a of targets) {
    let chosen = -1;
    for (let step = 0; step < healthyNodes.length; step++) {
      const idx = (next + step) % healthyNodes.length;
      if (remCap[idx] > 0) { chosen = idx; break; }
    }
    if (chosen < 0) break;
    const node = healthyNodes[chosen];
    try {
      await subSetAccountProxy(adapter, a.slotId, node.url);
    } catch (e) {
      continue; // 写失败回补名额
    }
    remCap[chosen]--;
    next = (chosen + 1) % healthyNodes.length;
    const sid = urlToSub.get(node.url);
    if (sid) {
      if (!perSubTrack.has(sid)) perSubTrack.set(sid, {});
      perSubTrack.get(sid)[a.slotId] = node.url;
    }
    assigned++;
  }
  if (assigned > 0) {
    for (const sub of subs) {
      const add = perSubTrack.get(sub.id);
      if (add) sub.assignedProxies = { ...(sub.assignedProxies || {}), ...add };
      sub.updatedAt = isoNow();
    }
    store.writeJSON("proxy-subscriptions.json", subs);
  }
  return assigned;
}

// 进程内互斥串行：手动操作排队执行；后台守护用 try 模式，忙时直接跳过本轮不堆积。
const _subSerialTails = new Map();

function withSubSerial(key, fn) {
  const prev = _subSerialTails.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  _subSerialTails.set(key, run.then(() => {}, () => {}));
  return run;
}

const _subManualPending = new Map();

async function tryWithSubSerial(key, fn) {
  if ((_subManualPending.get(key) || 0) > 0) return null; // 有手动操作排队/在途时后台守护跳过本轮
  return withSubSerial(key, fn);
}

// 手动请求进入链前先累加 pending 计数，执行完（含异常）递减；链本身保证串行执行不重叠。
function enterManualSubSerial(key, fn) {
  _subManualPending.set(key, (_subManualPending.get(key) || 0) + 1);
  return withSubSerial(key, async () => {
    try { return await fn(); } finally {
      const left = (_subManualPending.get(key) || 1) - 1;
      if (left <= 0) _subManualPending.delete(key); else _subManualPending.set(key, left);
    }
  });
}

const _subBgTimers = new Map();

function ensureSubBackgroundTimer(ctx, store, key, probeOpts) {
  if (_subBgTimers.has(key)) return;
  let lastAutoRefreshMs = Date.now();
  const timer = setInterval(() => {
    tryWithSubSerial(key, async () => {
      const prefs = readSubPrefs(store);
      const adapter = ctx.getAdapter();
      const safeAccounts = ctx.safeAccounts;
      const now = Date.now();
      if (prefs.refreshMinutes > 0 && now - lastAutoRefreshMs >= prefs.refreshMinutes * 60000) {
        lastAutoRefreshMs = now;
        const subs = store.readJSON("proxy-subscriptions.json", []) || [];
        if (subs.length) {
          await subRefreshAllCore(subs, probeOpts);
          store.writeJSON("proxy-subscriptions.json", subs);
        }
      }
      if (prefs.autoAssign && ctx.adapterCapabilities?.proxyAssign !== false) {
        await subAutoAssignUnproxiedCore({ adapter, store, safeAccounts, probeOpts });
      }
    }).catch(() => {});
  }, 30000);
  if (typeof timer.unref === "function") timer.unref();
  _subBgTimers.set(key, timer);
}

async function handleProxySubs(ctx, method, p, body, adapter) {
  const { store, safeAccounts } = ctx;
  const readSubs = () => store.readJSON("proxy-subscriptions.json", []) || [];
  const writeSubs = (arr) => store.writeJSON("proxy-subscriptions.json", arr);
  const subsListBody = (list) => subListBodyWithPrefs(store, list);
  const probeOpts = () => ({ timeoutMs: Math.max(1000, Number(process.env.PROXY_PROBE_TIMEOUT_MS || 6000)), concurrency: 8 });
  let subs = readSubs();

  async function buildSub({ name, url, content }) {
    let text = content;
    if (!text && url) text = await fetchSubscription(url, { allowPrivate: process.env.ALLOW_PRIVATE_SUB_URL === "1" });
    if (!text) throw Object.assign(new Error("需要提供订阅 url 或 content 内容"), { status: 400, type: "invalid_request" });
    const { nodes, skipped } = parseSubscriptionContent(text);
    if (!nodes.length) throw Object.assign(new Error("订阅内容中没有可用节点（支持 http/https/socks5/ss 节点）"), { status: 400, type: "no_proxy_nodes" });
    await probeNodes(nodes, probeOpts());
    const now = isoNow();
    return {
      id: "ps_" + randomHex(6), name: String(name || "").trim() || (() => { try { return new URL(url).hostname; } catch { return "代理订阅"; } })(),
      url: url || "", content: url ? "" : String(content || ""),
      maskedUrl: maskSubUrl(url || ""),
      nodes, skipped, createdAt: now, updatedAt: now, lastProbedAt: now, lastError: "", assignedProxies: {},
    };
  }

  async function setRealAccountProxy(slotId, proxyUrl) {
    return subSetAccountProxy(adapter, slotId, proxyUrl);
  }

  const lockKey = store.dir || ctx.rootDir || "default";
  ensureSubBackgroundTimer(ctx, store, lockKey, probeOpts());
  const listResp = () => subsListBody(subs);
  if (p === "/v1/admin/proxy/subscriptions" && method === "GET") return listResp();
  if (p === "/v1/admin/proxy/subscriptions" && method === "POST") {
    const sub = await buildSub({ name: body?.name, url: String(body?.url || "").trim(), content: body?.content });
    sub.maskedUrl = maskSubUrl(sub.url);
    subs.push(sub);
    writeSubs(subs);
    return { ok: true, subscription: publicSub(sub), ...listResp() };
  }

  // 全局订阅控制（id="all" 必须在 mAct / mOne 单订阅路由之前特判，否则会被当成普通订阅 id 返回 404）
  if (p === "/v1/admin/proxy/subscriptions/all" && method === "PATCH") {
    const b = body && typeof body === "object" ? body : {};
    if ("refreshMinutes" in b && (!Number.isInteger(b.refreshMinutes) || b.refreshMinutes < 0 || b.refreshMinutes > 1440)) {
      return { status: 400, body: { ok: false, error: { message: "定时刷新间隔必须是 0-1440 分钟（0=关闭）", type: "invalid_request_error" } } };
    }
    if ("maxPerNode" in b && (!Number.isInteger(b.maxPerNode) || b.maxPerNode < 1 || b.maxPerNode > 100)) {
      return { status: 400, body: { ok: false, error: { message: "每节点支持账号数必须是 1-100 的整数", type: "invalid_request_error" } } };
    }
    if ("autoAssign" in b && typeof b.autoAssign !== "boolean") {
      return { status: 400, body: { ok: false, error: { message: "自动分配开关必须是布尔值", type: "invalid_request_error" } } };
    }
    return enterManualSubSerial(lockKey, async () => {
      const prefs = readSubPrefs(store);
      if ("refreshMinutes" in b) prefs.refreshMinutes = b.refreshMinutes;
      if ("maxPerNode" in b) prefs.maxPerNode = b.maxPerNode;
      if ("autoAssign" in b) prefs.autoAssign = b.autoAssign;
      writeSubPrefs(store, prefs);
      let autoAssigned = 0;
      if (prefs.autoAssign) {
        autoAssigned = await subAutoAssignUnproxiedCore({ adapter, store, safeAccounts, probeOpts });
      }
      return { ok: true, ...listResp(), autoRefreshMinutes: prefs.refreshMinutes, maxPerNode: prefs.maxPerNode, autoAssign: prefs.autoAssign, autoAssigned };
    });
  }

  if (p === "/v1/admin/proxy/subscriptions/all" && method === "DELETE") {
    return enterManualSubSerial(lockKey, async () => {
      const curSubs = readSubs();
      subs = curSubs;
      try {
        const { all } = await safeAccounts(adapter);
        const { results } = await subClearProxiesCore({ adapter, subs, allAccounts: all, slotFilter: null });
        writeSubs([]);
        return { ok: true, cleared: results.length, ...subsListBody([]) };
      } catch (e) {
        writeSubs(subs);
        return { status: e.status || 500, body: { ok: false, error: { message: e.message || "清理失败", type: e.type || "proxy_clear_failed" }, ...listResp() } };
      }
    });
  }

  const mAllAct = p.match(/^\/v1\/admin\/proxy\/subscriptions\/all\/(refresh|probe|apply|clear)$/);
  if (mAllAct && method === "POST") {
    const act = mAllAct[1];
    return enterManualSubSerial(lockKey, async () => {
      subs = readSubs();
      try {
        if (act === "refresh") {
          const refreshed = await subRefreshAllCore(subs, probeOpts);
          writeSubs(subs);
          const prefs = readSubPrefs(store);
          const autoAssigned = prefs.autoAssign ? await subAutoAssignUnproxiedCore({ adapter, store, safeAccounts, probeOpts }) : 0;
          return { ok: true, refreshed, ...listResp(), autoAssigned };
        }
        if (act === "probe") {
          await subProbeAllCore(subs, probeOpts);
          writeSubs(subs);
          const prefs = readSubPrefs(store);
          const autoAssigned = prefs.autoAssign ? await subAutoAssignUnproxiedCore({ adapter, store, safeAccounts, probeOpts }) : 0;
          return { ok: true, ...listResp(), autoAssigned };
        }
        if (act === "clear") {
          const { all } = await safeAccounts(adapter);
          const slotFilter = Array.isArray(body?.slotIds) && body.slotIds.length ? new Set(body.slotIds) : null;
          const { results, failures } = await subClearProxiesCore({ adapter, subs, allAccounts: all, slotFilter });
          writeSubs(subs);
          return { ok: failures.length === 0, subscriptionId: "all", affected: results.length, cleared: results.length, assignments: results, failures, ...listResp() };
        }
        // act === "apply"：跨全部订阅合并去重节点 → 未探测先探测 → 健康且按延迟最快优先 → 每节点上限 maxPerNode
        let allNodes = subCollectAllNodes(subs);
        if (allNodes.some((n) => typeof n.healthy !== "boolean")) {
          await subProbeAllCore(subs, probeOpts);
          writeSubs(subs);
          allNodes = subCollectAllNodes(subs);
        }
        const idFilter = new Set(Array.isArray(body?.nodeIds) ? body.nodeIds.map(String) : []);
        const healthyNodes = [];
        let unhealthySkipped = 0;
        for (const n of allNodes) {
          if (idFilter.size && !idFilter.has(String(n.id))) continue;
          if (n.healthy === true) healthyNodes.push(n);
          else unhealthySkipped++;
        }
        const sortedNodes = subSortByLatency(healthyNodes);
        if (!sortedNodes.length) {
          return { status: 400, body: { ok: false, error: { message: "全部订阅中没有可用节点，请先点「检测」", type: "no_healthy_proxy_nodes" } } };
        }
        const { all } = await safeAccounts(adapter);
        let targets;
        const slotIds = Array.isArray(body?.slotIds) ? body.slotIds : [];
        if (slotIds.length) targets = all.filter((a) => slotIds.includes(a.slotId));
        else {
          const sc = String(body?.scope || "enabled").trim() || "enabled";
          targets = sc === "all" ? all : sc === "unproxied" ? all.filter((a) => a.enabled !== false && !String(a.proxyUrl || "").trim()) : all.filter((a) => a.enabled !== false);
        }
        if (!targets.length) {
          return { status: 400, body: { ok: false, error: { message: "当前范围内没有目标账号", type: "no_target_accounts" } } };
        }
        const prefs = readSubPrefs(store);
        const res = await subApplyTargetsCore({ adapter, targets, allAccounts: all, nodes: sortedNodes, maxPerNode: prefs.maxPerNode, subs, writeSubs });
        return {
          ok: true, subscriptionId: "all", scope: String(body?.scope || "enabled"),
          affected: res.assignments.length, changed: res.changed, nodeCount: sortedNodes.length,
          unhealthySkipped, maxPerNode: prefs.maxPerNode, maxAccounts: res.capacity,
          requestedTargets: targets.length, unassigned: res.unassigned, clearedOverflow: res.clearedOverflow,
          assignments: res.assignments, ...listResp(),
        };
      } catch (e) {
        return { status: e.status || 502, body: { ok: false, error: { message: e.message || "操作失败", type: e.type || "subscription_error" }, ...listResp() } };
      }
    });
  }

  const mAct = p.match(/^\/v1\/admin\/proxy\/subscriptions\/([^/]+)\/(refresh|probe|apply|clear)$/);
  if (mAct && method === "POST") {
    const id = decodeURIComponent(mAct[1]), act = mAct[2];
    return enterManualSubSerial(lockKey, async () => {
      subs = readSubs();
      const sub = subs.find((s) => s.id === id);
      if (!sub) return { status: 404, body: { ok: false, error: { message: "订阅不存在", type: "not_found" } } };
      try {
        if (act === "refresh") {
          if (!sub.url) throw Object.assign(new Error("该订阅无 URL，无法刷新"), { status: 400 });
          const text = await fetchSubscription(sub.url, { allowPrivate: process.env.ALLOW_PRIVATE_SUB_URL === "1" });
          const parsed = parseSubscriptionContent(text);
          if (!parsed.nodes.length) throw Object.assign(new Error("刷新后订阅无可用节点"), { status: 400 });
          await probeNodes(parsed.nodes, probeOpts());
          sub.nodes = parsed.nodes; sub.skipped = parsed.skipped; sub.lastProbedAt = isoNow(); sub.lastError = "";
        } else if (act === "probe") {
          await probeNodes(sub.nodes || [], probeOpts());
          sub.lastProbedAt = isoNow(); sub.lastError = "";
        } else if (act === "apply") {
          const nodes = sub.nodes || [];
          const idFilter = new Set(Array.isArray(body?.nodeIds) && body.nodeIds.length ? body.nodeIds.map(String) : []);
          const unknown = nodes.filter((n) => (idFilter.size === 0 || idFilter.has(String(n.id))) && typeof n.healthy !== "boolean");
          if (unknown.length) {
            await probeNodes(nodes, probeOpts());
            sub.lastProbedAt = isoNow(); sub.lastError = "";
          }
          const healthyNodes = subSortByLatency(nodes.filter((n) => n.healthy === true && (idFilter.size === 0 || idFilter.has(String(n.id)))));
          const unhealthySkipped = nodes.filter((n) => idFilter.size === 0 || idFilter.has(String(n.id))).length - healthyNodes.length;
          if (!healthyNodes.length) throw Object.assign(new Error("没有可用的代理节点（全部探测不可用）"), { status: 400, type: "no_healthy_proxy_nodes" });
          const { all } = await safeAccounts(adapter);
          let targets;
          const slotIds = Array.isArray(body?.slotIds) ? body.slotIds : [];
          if (slotIds.length) targets = all.filter((a) => slotIds.includes(a.slotId));
          else {
            const sc = String(body?.scope || "enabled");
            targets = sc === "all" ? all : sc === "unproxied" ? all.filter((a) => a.enabled !== false && !String(a.proxyUrl || "").trim()) : all.filter((a) => a.enabled !== false);
          }
          if (!targets.length) throw Object.assign(new Error("没有符合条件的账号"), { status: 400, type: "no_target_accounts" });
          const prefs = readSubPrefs(store);
          const res = await subApplyTargetsCore({ adapter, targets, allAccounts: all, nodes: healthyNodes, maxPerNode: prefs.maxPerNode, subs, writeSubs });
          return {
            ok: res.failures.length === 0, subscriptionId: sub.id, scope: body?.scope || "enabled",
            affected: res.assignments.length, changed: res.changed, nodeCount: healthyNodes.length,
            unhealthySkipped, maxPerNode: prefs.maxPerNode, maxAccounts: res.capacity,
            requestedTargets: targets.length, unassigned: res.unassigned, clearedOverflow: res.clearedOverflow,
            assignments: res.assignments, failures: res.failures, ...listResp(),
          };
        } else if (act === "clear") {
          const { all } = await safeAccounts(adapter);
          const slotFilter = Array.isArray(body?.slotIds) && body.slotIds.length ? new Set(body.slotIds) : null;
          const { results, failures } = await subClearProxiesCore({ adapter, subs: [sub], allAccounts: all, slotFilter });
          writeSubs(subs);
          return { ok: failures.length === 0, subscriptionId: sub.id, affected: results.length, cleared: results.length, assignments: results, failures, ...listResp() };
        }
        sub.updatedAt = isoNow();
        writeSubs(subs);
        return { ok: true, subscription: publicSub(sub), ...listResp() };
      } catch (e) {
        sub.lastError = e.message || "操作失败"; sub.updatedAt = isoNow();
        writeSubs(subs);
        return { status: e.status || 502, body: { ok: false, error: { message: sub.lastError, type: e.type || "subscription_error" }, ...listResp() } };
      }
    });
  }

  const mOne = p.match(/^\/v1\/admin\/proxy\/subscriptions\/([^/]+)$/);
  if (mOne) {
    const id = decodeURIComponent(mOne[1]);
    const idx = subs.findIndex((s) => s.id === id);
    if (idx < 0) return { status: 404, body: { ok: false, error: { message: "订阅不存在", type: "not_found" } } };
    if (method === "DELETE") {
      return enterManualSubSerial(lockKey, async () => {
        subs = readSubs();
        const target = subs.find((s) => s.id === id);
        if (!target) return { status: 404, body: { ok: false, error: { message: "订阅不存在", type: "not_found" } } };
        // 删订阅前先清掉它已分配的独立代理（手动代理不受影响），避免订阅删除后留下清不掉的孤儿代理
        try {
          const { all } = await safeAccounts(adapter);
          await subClearProxiesCore({ adapter, subs: [target], allAccounts: all, slotFilter: null });
        } catch (e) {
          return { status: e.status || 500, body: { ok: false, error: { message: e.message || "删除前清理代理失败", type: e.type || "proxy_clear_failed" } } };
        }
        subs = subs.filter((s) => s.id !== id);
        writeSubs(subs);
        return { ok: true, ...listResp() };
      });
    }
    if (method === "PATCH") {
      const sub = subs[idx];
      if (body?.name && String(body.name).trim()) sub.name = String(body.name).trim();
      if ("url" in (body || {}) || "content" in (body || {})) {
        const b = await buildSub({ name: sub.name, url: body.url !== undefined ? String(body.url || "").trim() : sub.url, content: body.content !== undefined ? body.content : sub.content });
        b.id = sub.id; b.createdAt = sub.createdAt; b.assignedProxies = sub.assignedProxies || {};
        b.maskedUrl = maskSubUrl(b.url);
        subs[idx] = b;
      } else sub.updatedAt = isoNow();
      writeSubs(subs);
      return { ok: true, subscription: publicSub(subs[idx]), ...listResp() };
    }
  }
  return undefined;
}
