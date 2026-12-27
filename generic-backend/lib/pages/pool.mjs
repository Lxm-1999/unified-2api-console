// 第二页 · 号池（hash #/pool，tab credentials）：号池额度/状态、分组、凭证 CRUD/批量/导入导出/本地导入/智能体/云会话、OAuth 授权。
// 说明：OAuth 字段与状态由项目适配器实现（不同平台 OAuth/验证码/Token 授权方式不同）；模板只统一接口契约与前端形状。
import { normLb, unwrap } from "./context.mjs";
import { keyPoolView } from "../normalize.mjs";
import { computeUsage } from "../aggregate.mjs";
import { isoNow, num, numOrNull } from "../util.mjs";

export async function handlePool(ctx, { method, path: p, query, body }) {
  const { getAdapter, store, settingsView, safeAccounts, safeAdapterLogs, keyViews, groupSummaries, withPoolSnapshot, startedAtMs } = ctx;
  const adapter = getAdapter();
  const m = String(method || "GET").toUpperCase();

  // 号池账号列表与额度
  if (p === "/v1/quota" && m === "GET") {
    const force = query?.get?.("force") === "1";
    const includeDisabled = query?.get?.("includeDisabled") === "1";
    const slotFilter = (query?.get?.("slotIds") || "").split(",").map((s) => s.trim()).filter(Boolean);
    const { all, lb } = await safeAccounts(adapter, { force, query });
    const filtered = slotFilter.length ? all.filter((a) => slotFilter.includes(a.slotId)) : all;
    const settings = adapter.getSettings ? settingsView(await adapter.getSettings().catch(() => ({}))) : {};
    const keyPool = keyPoolView(filtered);
    let logs = [];
    try { logs = await safeAdapterLogs(adapter); } catch { logs = []; }
    const keys = await keyViews(adapter, logs).catch(() => []);
    const groups = await groupSummaries(adapter, all, keys);
    const usage = computeUsage({ logs, accounts: keyPool, settings: settingsView({ lbStrategy: lb }), groups, startedAtMs, uptimeSeconds: Math.round((Date.now() - startedAtMs) / 1000) });
    return {
      object: "list",
      accounts: includeDisabled ? keyPool : keyPool.filter((a) => a.enabled !== false),
      settings: { lbStrategy: normLb(lb || settings.lbStrategy) },
      runtime: { standbyWs: 0 }, groups, keyPool, affinities: [], gatewaySessionUsage: usage.gatewaySessionUsage,
    };
  }

  // 分组
  if (p === "/v1/admin/groups" && m === "GET") {
    const [{ all }, keys] = await Promise.all([safeAccounts(adapter), keyViews(adapter, []).catch(() => [])]);
    return { ok: true, groups: await groupSummaries(adapter, all, keys) };
  }
  if (p === "/v1/admin/groups" && m === "POST") {
    const name = String(body?.name || "").trim();
    if (!name) return { status: 400, body: { ok: false, error: { message: "分组名不能为空", type: "invalid_group" } } };
    if (typeof adapter.createGroup !== "function") return { status: 501, body: { ok: false, error: { message: "当前适配器不支持分组创建", type: "not_supported" } } };
    const r = unwrap(await adapter.createGroup(name));
    if (r.status >= 400) return r;
    const [{ all }, keys] = await Promise.all([safeAccounts(adapter), keyViews(adapter, []).catch(() => [])]);
    return { ok: true, name, ...r.body, groups: await groupSummaries(adapter, all, keys) };
  }
  const gm = p.match(/^\/v1\/admin\/groups\/([^/]+)$/);
  if (gm) {
    const name = decodeURIComponent(gm[1]);
    if (m === "PATCH") {
      const nn = String(body?.name || "").trim();
      if (!nn) return { status: 400, body: { ok: false, error: { message: "新分组名不能为空", type: "invalid_group" } } };
      const r = unwrap(await adapter.renameGroup(name, nn, body));
      if (r.status >= 400) return r;
      const [{ all }, keys] = await Promise.all([safeAccounts(adapter), keyViews(adapter, []).catch(() => [])]);
      return { ok: true, oldName: name, newName: nn, ...r.body, groups: await groupSummaries(adapter, all, keys) };
    }
    if (m === "DELETE") {
      const r = unwrap(await adapter.deleteGroup(name));
      if (r.status >= 400) return r;
      const [{ all }, keys] = await Promise.all([safeAccounts(adapter), keyViews(adapter, []).catch(() => [])]);
      return { ok: true, ...r.body, groups: await groupSummaries(adapter, all, keys) };
    }
  }

  // 号池凭证 CRUD / 导入导出 / OAuth
  if (p === "/v1/admin/keys" && m === "POST") {
    const r = unwrap(await adapter.createAccount({ body }));
    if (r.status >= 400) return r;
    return withPoolSnapshot(adapter, r.body);
  }
  if (p === "/v1/admin/keys/batch" && m === "POST") {
    const r = unwrap(await adapter.batchAccounts({ body }));
    if (r.status >= 400) return r;
    return withPoolSnapshot(adapter, r.body);
  }
  if (p === "/v1/admin/keys/export" && m === "POST") {
    if (!adapter.exportAccounts) return { status: 501, body: { ok: false, error: { message: "当前适配器不支持凭证导出", type: "not_supported" } } };
    return unwrap(await adapter.exportAccounts({ body }));
  }
  if (p === "/v1/admin/keys/import-json" && m === "POST") {
    if (!adapter.importAccounts) return { status: 501, body: { ok: false, error: { message: "当前适配器不支持导入", type: "not_supported" } } };
    const r = unwrap(await adapter.importAccounts({ body }));
    if (r.status >= 400) return r;
    return withPoolSnapshot(adapter, r.body);
  }
  if (p === "/v1/admin/keys/local-import/preview" && m === "GET") {
    if (!adapter.localImportPreview) return { ok: true, supported: false, source: adapter.kind || "adapter", accounts: [], errors: [] };
    return unwrap(await adapter.localImportPreview());
  }
  if (p === "/v1/admin/keys/local-import" && m === "POST") {
    if (!adapter.localImport) return { status: 501, body: { ok: false, error: { message: "当前适配器不支持本机导入", type: "not_supported" } } };
    const r = unwrap(await adapter.localImport({ body }));
    if (r.status >= 400) return r;
    return withPoolSnapshot(adapter, r.body);
  }
  if (p === "/v1/admin/keys/clear-cloud-sessions" && m === "POST") {
    if (!adapter.clearCloudSessions) return { status: 501, body: { ok: false, error: { message: "该项目不支持云端会话清理", type: "not_supported" } } };
    return unwrap(await adapter.clearCloudSessions({ body }));
  }
  if (p === "/v1/admin/keys/sync-agents" && m === "POST") {
    if (!adapter.syncAgents) return { status: 501, body: { ok: false, error: { message: "该项目不支持同步云端智能体", type: "not_supported" } } };
    return unwrap(await adapter.syncAgents({ body }));
  }
  const agm = p.match(/^\/v1\/admin\/keys\/([^/]+)\/agents(?:\/(ensure|update))?$/);
  if (agm) {
    const slotId = decodeURIComponent(agm[1]), sub = agm[2] || "";
    if (!sub && m === "GET" && adapter.getSlotAgents) return unwrap(await adapter.getSlotAgents(slotId, { query }));
    if (sub === "ensure" && m === "POST" && adapter.ensureSlotAgents) return unwrap(await adapter.ensureSlotAgents(slotId, { body }));
    if (sub === "update" && m === "POST" && adapter.updateSlotAgents) return unwrap(await adapter.updateSlotAgents(slotId, { body }));
    return { status: 501, body: { ok: false, error: { message: "该项目不支持智能体绑定管理", type: "not_supported" } } };
  }
  const rcm = p.match(/^\/v1\/admin\/keys\/([^/]+)\/recheck$/);
  if (rcm && m === "POST") {
    const r = unwrap(await adapter.recheckAccount(decodeURIComponent(rcm[1])));
    if (r.status >= 400) return r;
    return withPoolSnapshot(adapter, r.body);
  }
  const km = p.match(/^\/v1\/admin\/keys\/([^/]+)$/);
  if (km && !["batch", "export", "import-json", "local-import", "sync-agents", "clear-cloud-sessions"].includes(decodeURIComponent(km[1]))) {
    const slotId = decodeURIComponent(km[1]);
    if (m === "PATCH") { const r = unwrap(await adapter.updateAccount(slotId, { body })); if (r.status >= 400) return r; return withPoolSnapshot(adapter, r.body); }
    if (m === "DELETE") { const r = unwrap(await adapter.deleteAccount(slotId)); if (r.status >= 400) return r; return withPoolSnapshot(adapter, r.body); }
  }

  // OAuth（具体授权协议由项目适配器决定：buddy-switch 三平台 / 项目自定义 OAuth 或网页登录）
  if (p === "/v1/admin/oauth/discovery-url" && m === "POST") {
    if (!adapter.oauthDiscoveryUrl) return { status: 501, body: { ok: false, error: { message: "该平台不支持 OAuth discovery-url", type: "not_supported" } } };
    return unwrap(await adapter.oauthDiscoveryUrl({ body }));
  }
  if (p === "/v1/admin/oauth/start" && m === "POST") {
    if (!adapter.oauthStart) return { status: 501, body: { ok: false, error: { message: "该平台不支持 OAuth 授权", type: "not_supported" } } };
    return unwrap(await adapter.oauthStart({ body }));
  }
  if (p === "/v1/admin/oauth/status" && m === "GET") {
    if (!adapter.oauthStatus) return { status: 501, body: { ok: false, error: { message: "该平台不支持 OAuth 状态轮询", type: "not_supported" } } };
    return unwrap(await adapter.oauthStatus({ query }));
  }
  if (p === "/v1/admin/oauth/complete" && m === "POST") {
    if (!adapter.oauthComplete) return { status: 501, body: { ok: false, error: { message: "该平台不支持 OAuth 手动回调完成", type: "not_supported" } } };
    return unwrap(await adapter.oauthComplete({ body }));
  }

  return undefined;
}
