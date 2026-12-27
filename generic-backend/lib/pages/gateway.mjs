// 第五页 · 网关（hash #/gateway，tab clientkeys）：网关密钥 CRUD/批量/清理过期/复制明文 + 在线测试。
import { unwrap } from "./context.mjs";

export async function handleGateway(ctx, { method, path: p, body }) {
  const { getAdapter, localGateway, safeAdapterLogs, keyViews, safeAccounts, groupSummaries, withPoolSnapshot } = ctx;
  const adapter = getAdapter();
  const m = String(method || "GET").toUpperCase();

  if (p === "/v1/admin/client-keys" && m === "GET") {
    const logs = await safeAdapterLogs(adapter).catch(() => []);
    const [keys, { all }] = await Promise.all([keyViews(adapter, logs), safeAccounts(adapter).catch(() => ({ all: [] }))]);
    const groups = await groupSummaries(adapter, all, keys);
    return { clientKeys: keys, groups };
  }
  if (p === "/v1/admin/client-keys" && m === "POST") {
    const r = unwrap(await adapter.createClientKey({ body }));
    if (r.status >= 400) return r;
    return withPoolSnapshot(adapter, r.body, { includeKeys: true });
  }
  if (p === "/v1/admin/client-keys/batch" && m === "POST") {
    const r = unwrap(await adapter.batchClientKeys({ body }));
    if (r.status >= 400) return r;
    return withPoolSnapshot(adapter, r.body, { includeKeys: true });
  }
  if (p === "/v1/admin/client-keys/purge-expired" && m === "POST") {
    const r = unwrap(await adapter.purgeExpiredClientKeys());
    if (r.status >= 400) return r;
    return withPoolSnapshot(adapter, r.body, { includeKeys: true });
  }
  const ckr = p.match(/^\/v1\/admin\/client-keys\/([^/]+)\/reveal$/);
  if (ckr && m === "GET") return unwrap(await adapter.revealClientKey(decodeURIComponent(ckr[1])));
  const ckm = p.match(/^\/v1\/admin\/client-keys\/([^/]+)$/);
  if (ckm) {
    const id = decodeURIComponent(ckm[1]);
    if (m === "PATCH") { const r = unwrap(await adapter.updateClientKey(id, { body })); if (r.status >= 400) return r; return withPoolSnapshot(adapter, r.body, { includeKeys: true }); }
    if (m === "DELETE") { const r = unwrap(await adapter.deleteClientKey(id)); if (r.status >= 400) return r; return withPoolSnapshot(adapter, r.body, { includeKeys: true }); }
  }
  if (p === "/v1/admin/playground" && m === "POST") {
    if (localGateway) {
      const pr = await localGateway.playground({ model: body?.model, prompt: body?.prompt });
      return { status: pr.status, body: pr.body };
    }
    if (!adapter.playground) return { status: 501, body: { ok: false, error: { message: "当前适配器不支持在线测试", type: "not_supported" } } };
    return unwrap(await adapter.playground({ body }));
  }
  return undefined;
}
