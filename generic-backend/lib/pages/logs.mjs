// 第三页 · 日志（hash #/logs，tab logs）：列表、详情抽屉、清空。
import { num, parseTimeMs } from "../util.mjs";
import { publicLog, normalizeLog } from "../normalize.mjs";
import { unwrap } from "./context.mjs";

export async function handleLogs(ctx, { method, path: p, query }) {
  const { getAdapter, safeAdapterLogs, getLastLogsNormalized } = ctx;
  const adapter = getAdapter();
  const m = String(method || "GET").toUpperCase();

  if (p === "/v1/admin/logs" && m === "GET") {
    const rg = String(query?.get?.("range") || "").toLowerCase().trim();
    const statusFilter = String(query?.get?.("status") || "all").toLowerCase().trim();
    // 默认无参数时保持原行为：返回最新 ≤200 条（兼容契约与前端轮询）
    if (!rg && statusFilter === "all") {
      const logs = await safeAdapterLogs(adapter);
      return { logs: logs.slice(0, 200).map(publicLog) };
    }
    if (rg && !["today", "7d", "30d"].includes(rg)) {
      return { status: 400, body: { ok: false, error: { message: "range 仅支持 today / 7d / 30d", type: "invalid_request_error" } } };
    }
    if (!["all", "error"].includes(statusFilter)) {
      return { status: 400, body: { ok: false, error: { message: "status 仅支持 all / error", type: "invalid_request_error" } } };
    }
    let limit = 200;
    const rawLimit = query?.get?.("limit");
    if (rawLimit !== undefined && rawLimit !== "") {
      const n = Number(rawLimit);
      if (Number.isFinite(n)) limit = Math.min(1000, Math.max(1, Math.floor(n)));
    }
    let sinceMs = -Infinity;
    if (rg) {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      if (rg === "7d") d.setDate(d.getDate() - 6);
      else if (rg === "30d") d.setDate(d.getDate() - 29);
      sinceMs = d.getTime();
    }
    const logs = await safeAdapterLogs(adapter);
    const matched = [];
    for (const l of logs) {
      const norm = l && l._t ? l : normalizeLog(l);
      const lt = Number(norm._t) || parseTimeMs(norm.startedAt) || 0;
      if (Number.isFinite(lt) && lt < sinceMs) continue;
      if (statusFilter === "error" && !(norm.status === "error" || (Number(norm.httpStatus) >= 400 && Number(norm.httpStatus) !== 499))) continue;
      matched.push(publicLog(norm));
    }
    return { logs: matched.slice(0, limit), totalMatched: matched.length };
  }
  if (p === "/v1/admin/logs/clear" && m === "POST") {
    if (!adapter.clearLogs) return { status: 501, body: { ok: false, error: { message: "当前适配器不支持清空日志", type: "not_supported" } } };
    return unwrap(await adapter.clearLogs());
  }
  const lm = p.match(/^\/v1\/admin\/logs\/([^/]+)$/);
  if (lm && m === "GET") {
    const id = decodeURIComponent(lm[1]);
    let hit = getLastLogsNormalized().find((l) => l.id === id);
    if (!hit) {
      const all = await safeAdapterLogs(adapter).catch(() => []);
      hit = all.find((l) => l.id === id);
    }
    if (!hit) return { status: 404, body: { ok: false, error: { message: "日志不存在: " + id, type: "not_found" } } };
    const pub = publicLog(hit);
    if (!Array.isArray(pub.attempts)) delete pub.attempts;
    return { ...pub, imageCount: pub.imageCount ?? null, toolNames: pub.toolNames ?? null, messageCount: num(pub.messageCount, 0), fingerprint: pub.fingerprint && typeof pub.fingerprint === "object" ? pub.fingerprint : {} };
  }
  return undefined;
}
