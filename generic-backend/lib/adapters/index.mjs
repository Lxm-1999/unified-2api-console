// 适配器工厂 + 项目微调加载器（支持任何技术栈的项目只写差异化逻辑）。
// 内置 kind：buddy-switch / magpie / cockpit / local。
// 项目微调文件：项目根 <root>/project-adapter.mjs（upgrade 永不覆盖此文件）。
//   export default function createProjectAdapter({ base, store, config, rootDir, profile }) {
//     return {
//       // 方法签名与 base 完全一致；this 指向 { base, store, config, rootDir, profile }
//       async updateAccount(slotId, { body }) {
//         // 自定义项目逻辑……；也可调用 this.base.updateAccount(slotId, { body })
//       },
//       // 任意自定义 HTTP 接口：返回 { status, body } 或 null（继续走内置路由）
//       async handleCustom(method, p, { query, body }) {
//         if (p === "/v1/admin/my-extra" && method === "GET") return { status: 200, body: { ok: true } };
//         return null;
//       },
//       capabilities: { myFlag: true }
//     };
//   }
// 也可以直接导出 { handlers: {...}, capabilities: {...}, handleCustom } 对象。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuddySwitchAdapter } from "./buddy-switch.mjs";
import { createMagpieAdapter } from "./magpie.mjs";
import { createCockpitAdapter } from "./cockpit.mjs";

export function createBuiltinByKind(kind, ctx, profile = ctx.profile || {}) {
  const k = String(kind || profile.kind || "local").toLowerCase();
  if (k === "buddy-switch") return createBuddySwitchAdapter({ ...ctx, profile: { ...profile, kind: "buddy-switch" } });
  if (k === "magpie") return createMagpieAdapter({ ...ctx, profile: { ...profile, kind: "magpie" } });
  if (k === "cockpit") return createCockpitAdapter({ ...ctx, profile: { ...profile, kind: "cockpit" } });
  if (k === "local") return ctx.localAdapter;
  throw new Error(`未知的内置 adapter kind: ${kind}（支持 buddy-switch / magpie / cockpit / local）`);
}

function wrapCustomObject(base, custom, envCtx) {
  if (!custom || typeof custom !== "object") return base;
  const handlers = custom.handlers && typeof custom.handlers === "object" ? { ...custom.handlers, ...custom } : { ...custom };
  delete handlers.handlers;
  delete handlers.capabilities;
  const capabilities = { ...(base.capabilities || {}), ...(custom.capabilities || {}) };
  const bindEnv = {
    base, store: envCtx.store, config: envCtx.config, rootDir: envCtx.rootDir,
    profile: envCtx.profile, log: (...a) => console.log("[project-adapter]", ...a),
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "then") return undefined; // 防止 async return Proxy 时被当作 thenable 调用
      if (prop === "capabilities") return capabilities;
      if (prop === "isCustomWrapped") return true;
      const v = handlers[prop];
      if (typeof v === "function") return (...args) => v.apply(bindEnv, args);
      if (v !== undefined) return v;
      const bv = target[prop];
      return typeof bv === "function" ? bv.bind(target) : bv;
    },
  });
}

function baseAdapterProfile(a) { return a?.profile || null; }

export async function loadAdapterWithCustom({ rootDir, store, config, profile, baseAdapter }) {
  const envCtx = { rootDir, store, config, profile };
  let base = baseAdapter;
  const file = path.join(rootDir, "project-adapter.mjs");
  if (!fs.existsSync(file)) return base;
  try {
    const st = fs.statSync(file);
    const url = pathToFileURL(file).href + "?v=" + Math.floor(st.mtimeMs * 1000);
    const mod = await import(url);
    const factory = mod.default || mod.createProjectAdapter || mod.createAdapter;
    let custom;
    if (typeof factory === "function") custom = await factory({ base, store, config, rootDir, profile });
    else custom = mod.adapter || mod.default || mod;
    return wrapCustomObject(base, custom, envCtx);
  } catch (e) {
    console.error(`[generic-backend] 项目微调模块 project-adapter.mjs 加载失败（后续业务接口将明确报 500，绝不静默回退假成功）: ${e.stack || e.message || e}`);
    // 自定义文件存在但语法/执行错误：包装一个强制报错的代理，避免悄悄用内置顶替导致"假成功"
    return new Proxy(base, {
      get(target, prop) {
        if (prop === "then") return undefined;
        if (prop === "capabilities") return target.capabilities;
        if (prop === "loadError") return e.message || String(e);
        if (typeof prop === "symbol") return target[prop];
        return (...args) => { throw Object.assign(new Error(`项目微调模块 project-adapter.mjs 加载失败：${e.message || e}`), { status: 500, type: "project_adapter_load_error" }); };
      },
    });
  }
}
