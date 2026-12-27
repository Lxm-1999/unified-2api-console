// 第一页 · 总览（hash #/overview，tab overview）：/v1/admin/overview 与 /v1/usage。
import { keyPoolView } from "../normalize.mjs";
import { computeUsage, computeOverview } from "../aggregate.mjs";

export async function handleOverview(ctx, { method, path: p, query }) {
  const { getAdapter, safeAccounts, safeAdapterLogs, keyViews, groupSummaries, startedAtMs } = ctx;
  const adapter = getAdapter();
  const m = String(method || "GET").toUpperCase();

  if ((p === "/v1/admin/overview") && m === "GET") {
    const range = query?.get?.("range") || "today";
    if (!["today", "7d", "30d"].includes(range)) return { status: 400, body: { ok: false, error: { message: "range 仅支持 today | 7d | 30d", type: "invalid_range" } } };
    const [logs, accR, keys] = await Promise.all([
      safeAdapterLogs(adapter).catch(() => []),
      safeAccounts(adapter).catch(() => ({ all: [] })),
      keyViews(adapter, []).catch(() => []),
    ]);
    const groups = await groupSummaries(adapter, accR.all, keys).catch(() => []);
    return computeOverview({ range, logs, accounts: keyPoolView(accR.all), groups, startedAtMs });
  }

  // /v1/usage 与号池共用（号池页轮询也读它），放在总览聚合模块
  if (p === "/v1/usage" && m === "GET") {
    const [logs, accR, keys] = await Promise.all([
      safeAdapterLogs(adapter).catch(() => []),
      safeAccounts(adapter).catch(() => ({ all: [] })),
      keyViews(adapter, []).catch(() => []),
    ]);
    const groups = await groupSummaries(adapter, accR.all, keys).catch(() => []);
    return computeUsage({ logs, accounts: keyPoolView(accR.all), settings: { lbStrategy: accR.lb }, groups, startedAtMs, uptimeSeconds: Math.round((Date.now() - startedAtMs) / 1000) });
  }
  return undefined;
}
