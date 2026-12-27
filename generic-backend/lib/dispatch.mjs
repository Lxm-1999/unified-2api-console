// 薄分发器（mode: "adapter" / "local" 共用）：按前端六大页顺序调用拆分后的页面路由模块。
// 页面顺序：总览 → 号池 → 日志 → 模型 → 网关 → 设置（全局/顶栏公共接口与项目自定义 handleCustom 钩子在前）。
// 适配器返回非 2xx 原样透传，绝不包装成假成功；出口统一为 {status, body, headers?}。
import { unwrap, createPageContext } from "./pages/context.mjs";
import { handleCommon } from "./pages/common.mjs";
import { handleOverview } from "./pages/overview.mjs";
import { handlePool } from "./pages/pool.mjs";
import { handleLogs } from "./pages/logs.mjs";
import { handleModels } from "./pages/models.mjs";
import { handleGateway } from "./pages/gateway.mjs";
import { handleSettings } from "./pages/settings.mjs";

export const PAGE_MODULES_ORDER = ["common", "overview(总览)", "pool(号池)", "logs(日志)", "models(模型)", "gateway(网关)", "settings(设置)"];

export function createUnifiedDispatcher({ rootDir, config, store, getAdapter, localGateway = null }) {
  const ctx = createPageContext({ rootDir, config, store, getAdapter, localGateway });
  const pageHandlers = [handleCommon, handleOverview, handlePool, handleLogs, handleModels, handleGateway, handleSettings];

  async function dispatchInner(args) {
    const { method, path: p, query, body } = args;
    const adapter = ctx.getAdapter();
    const m = String(method || "GET").toUpperCase();
    try {
      // 0) 项目自定义模块优先钩子（project-adapter.mjs 的 handleCustom）；null/undefined 继续走内置路由
      if (typeof adapter.handleCustom === "function") {
        const rawCustom = await adapter.handleCustom(m, p, { query, body, base: adapter });
        if (rawCustom !== null && rawCustom !== undefined) {
          const custom = unwrap(rawCustom);
          if (!(custom.status === 200 && custom.body && custom.body.__passThrough === true)) return custom;
        }
      }
      // 1) 公共 + 六大页面模块
      for (const h of pageHandlers) {
        const r = await h(ctx, args);
        if (r !== undefined && r !== null) return r;
      }
      return { status: 404, body: { ok: false, error: { message: `未实现的接口: ${m} ${p}`, type: "not_found" } } };
    } catch (e) {
      const status = Number(e?.status) || 500;
      const safeStatus = status >= 400 && status <= 599 ? status : 500;
      return { status: safeStatus, body: { ok: false, error: { message: e?.message ? String(e.message) : String(e), type: e?.type || "adapter_exception" } } };
    }
  }

  async function handle(args) {
    const r = await dispatchInner(args);
    if (r && typeof r.status === "number" && "body" in r) return r;
    return { status: 200, body: r ?? { ok: true } };
  }

  return { handle, runQuotaRefresh: ctx.runQuotaRefresh, restartQsTimer: ctx.restartQsTimer };
}
