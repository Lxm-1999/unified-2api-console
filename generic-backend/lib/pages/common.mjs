// 全局/顶栏公共接口（不属于六大业务页面，但六个页面都依赖）：会话探测、setup 状态、顶栏 nav-stats、额度自动同步。
import { num } from "../util.mjs";
import { normalizeModel } from "../normalize.mjs";

export async function handleCommon(ctx, { method, path: p, query, body }) {
  const { config, getAdapter, safeAccounts, safeAdapterLogs, keyViews, lsWithMeta, saveQs, runQuotaRefresh, restartQsTimer, startedAtMs } = ctx;
  const adapter = getAdapter();
  const m = String(method || "GET").toUpperCase();

  if (p === "/v1/admin/session" && m === "GET") return { ok: true };
  if (p === "/v1/admin/setup-status" && m === "GET") return { ok: true, needsSetup: false };

  if (p === "/admin/api/nav-stats" && m === "GET") {
    const [accR, modR, logsR, keysR] = await Promise.all([
      safeAccounts(adapter).catch(() => ({ all: [] })),
      adapter.getModels ? adapter.getModels().catch(() => ({ models: [] })) : { models: [] },
      safeAdapterLogs(adapter).catch(() => []),
      keyViews(adapter, []).catch(() => []),
    ]);
    const accs = accR.all || [];
    const models = (modR.models || []).map(normalizeModel);
    return {
      pool: [accs.filter((a) => a.enabled !== false && a.healthy !== false).length, accs.length],
      logs: Math.min(logsR.length, 200),
      models: [models.filter((x) => x.enabled !== false).length, models.length],
      gateway: keysR.length,
      version: String(config.version || "2.4.0"),
      runtime: { status: "运行中", uptimeSec: Math.round((Date.now() - startedAtMs) / 1000), cpuPct: 0, memPct: 0, tip: config.name || "统一网关" },
    };
  }
  if (p === "/admin/api/quota-auto-sync" && m === "GET") {
    const { all } = await safeAccounts(adapter).catch(() => ({ all: [] }));
    return { ok: true, ...lsWithMeta(), total: lsWithMeta().total || all.length };
  }
  if (p === "/admin/api/quota-auto-sync" && m === "POST") {
    if (body?.action === "refresh-all") {
      runQuotaRefresh(true).catch(() => {});
      return { ok: true, ...lsWithMeta(), running: true };
    }
    if ("intervalMinutes" in (body || {})) {
      const n = Number(body.intervalMinutes);
      if (!Number.isInteger(n) || n < 0 || n > 1440) return { status: 400, body: { ok: false, error: { message: "intervalMinutes 必须为 0-1440 整数", type: "invalid_request" } } };
      const cur = { ...lsWithMeta(), intervalMinutes: n };
      saveQs(cur); restartQsTimer();
      return { ok: true, ...cur };
    }
    return { status: 400, body: { ok: false, error: { message: "需要 intervalMinutes 或 action=refresh-all", type: "invalid_request" } } };
  }
  return undefined;
}
