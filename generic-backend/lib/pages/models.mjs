// 第四页 · 模型（hash #/models，tab models）：目录、批量启停、目录同步。
import { normalizeModel } from "../normalize.mjs";
import { unwrap } from "./context.mjs";

export async function handleModels(ctx, { method, path: p, body }) {
  const { getAdapter } = ctx;
  const adapter = getAdapter();
  const m = String(method || "GET").toUpperCase();

  if (p === "/v1/admin/models" && m === "GET") {
    const r = await adapter.getModels();
    const models = (r.models || []).map(normalizeModel);
    const disabledModels = Array.isArray(r.disabledModels) && r.disabledModels.length ? r.disabledModels.map(String) : models.filter((x) => !x.enabled).map((x) => x.id);
    return { models, disabledModels };
  }
  if (p === "/v1/admin/models/batch" && m === "POST") {
    const r = unwrap(await adapter.batchModels({ body }));
    if (r.status >= 400) return r;
    try {
      const fresh = await adapter.getModels();
      return { ...r.body, ok: true, models: (fresh.models || []).map(normalizeModel), disabledModels: (fresh.models || []).filter((x) => !x.enabled).map((x) => x.id) };
    } catch { return r; }
  }
  if (p === "/api/models/sync" && m === "POST") {
    if (!adapter.syncModels) return { status: 501, body: { ok: false, error: { message: "当前适配器不支持模型目录同步", type: "not_supported" } } };
    return unwrap(await adapter.syncModels({ body }));
  }
  return undefined;
}
