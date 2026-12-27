#!/usr/bin/env node
/**
 * 六页映射生成器：把「前端 6 大页 + 契约 78 端点 + 交互按钮 52 项」对齐成一份机器可读映射与人读文档。
 * 输入（全部运行时动态读取模板当前磁盘，绝不写死项数）：
 *   - frontend/index.html + manifest.json
 *   - backend-contract/api-contract.json
 *   - backend-contract/interactions.json
 * 输出：
 *   - backend-contract/page-map.json
 *   - docs/PAGE_MAP.md
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

const contract = readJson(path.join(ROOT, "backend-contract", "api-contract.json"));
const interactionsDoc = readJson(path.join(ROOT, "backend-contract", "interactions.json"));
const indexPath = path.join(ROOT, "frontend", "index.html");
const indexHtml = fs.readFileSync(indexPath, "utf8");

const SIX = [
  { id: "overview", label: "总览", order: 1, hash: "#/overview", hashAliases: [], tab: "overview", module: "generic-backend/lib/pages/overview.mjs", hint: "range today|7d|30d、KPI/积分维度、分布 tab、最近请求点击详情抽屉、异常数字跳号池筛选" },
  { id: "pool", label: "号池", order: 2, hash: "#/pool", hashAliases: ["#/credentials"], tab: "credentials", module: "generic-backend/lib/pages/pool.mjs", hint: "8s 轮询、添加凭证(OAuth/Token·JSON/本地导入)、筛选/搜索/排序、分配方式/并发/自动刷新、刷新额度、导出、分组管理、同步智能体、重测、清理云会话、清理冻结、批量启停/删/分组/代理、行内启停/分组/备注/代理/智能体/解封/删除" },
  { id: "logs", label: "日志", hash: "#/logs", hashAliases: [], tab: "logs", module: "generic-backend/lib/pages/logs.mjs", hint: "1s 轮询/暂停/手动刷新/清空、状态筛选 chips、账号筛选、搜索、重置、聚合视图、点击行诊断抽屉" },
  { id: "models", label: "模型", hash: "#/models", hashAliases: [], tab: "models", module: "generic-backend/lib/pages/models.mjs", hint: "目录加载/刷新(/api/models/sync)、单模型启停/全部启用/勾选启用·禁用·白名单、搜索、全选、别名折叠" },
  { id: "gateway", label: "网关", hash: "#/gateway", hashAliases: ["#/clientkeys"], tab: "clientkeys", module: "generic-backend/lib/pages/gateway.mjs", hint: "创建/编辑密钥、复制明文(reveal)、启停、重置次数、删除、清理过期、批量启停删、接入示例、在线测试 playground" },
  { id: "settings", label: "设置", order: 6, hash: "#/settings", hashAliases: ["#/routing"], tab: "routing", module: "generic-backend/lib/pages/settings.mjs", hint: "第一分组客户端契约(/api/client-drift*)、第二分组出口代理与设置保存、代理订阅全套、计划任务 schedule/run、版本弹窗与自更新(项目不支持时返回 501 可读说明)" },
];
SIX[2].order = 3; SIX[3].order = 4; SIX[4].order = 5;
const byLabel = Object.fromEntries(SIX.map((x) => [x.label, x]));

function mapPageLabel(raw) {
  const s = String(raw || "");
  const clean = s.replace(/（[^）]*）/g, "");
  const parts = clean.split("/").map((x) => x.trim()).filter(Boolean);
  const ids = parts.map((p) => byLabel[p]?.id).filter(Boolean);
  const uniq = [...new Set(ids)];
  if (uniq.length) return { ids: uniq, primary: uniq[0], sharedWith: uniq.slice(1), isGlobal: false };
  return { ids: ["global"], primary: "global", sharedWith: [], isGlobal: true };
}

function endpointLayer(ep) {
  const p = ep.path;
  if (ep.staticFile) return { layer: "common", owner: "server.mjs 托管本地 web/ 资产（覆盖即生效）" };
  if (p.startsWith("/api/client-drift")) return { layer: "common", owner: "server.mjs + generic-backend/lib/client-contract.mjs（三模式统一，proxy 优先透传原生）" };
  if (ep.reuse === "common") return { layer: "common", owner: "local 模式本地真实实现；adapter 模式经 lib/dispatch.mjs→适配器方法；proxy 模式透传原生/只读派生" };
  if (ep.reuse === "adapter") return { layer: "adapter", owner: "内置适配桥（buddy-switch/magpie/cockpit）或项目 project-adapter.mjs 微调；proxy 模式透传原生" };
  return { layer: "optional", owner: "项目可选能力；未实现时返回 4xx/501 可读错误，不假成功" };
}

function buildEndpointItem(e) {
  const pm = mapPageLabel(e.page);
  const ly = endpointLayer(e);
  return {
    id: e.id, method: e.method, path: e.path, probe: !!e.probe,
    contractPage: e.page, primary: pm.primary, sharedWith: pm.sharedWith,
    layer: ly.layer, owner: ly.owner,
    responseShape: e.response || (e.staticFile ? { contentType: e.contentType || "static" } : undefined),
  };
}

function buildInteractionItem(x) {
  return {
    id: x.id, label: x.label, area: x.area || "", reuse: x.reuse, contractPage: x.page,
    endpoints: x.endpoints || [], behavior: x.behavior || "", acceptance: x.acceptance || "",
  };
}

const endpoints = (contract.endpoints || []).map(buildEndpointItem);
const interactions = interactionsDoc.interactions || [];

const pagesOut = SIX.map((s) => {
  const eps = endpoints.filter((e) => e.primary === s.id || e.sharedWith.includes(s.id));
  const its = interactions.filter((x) => { const m = mapPageLabel(x.page); return !m.isGlobal && m.ids.includes(s.id); });
  return {
    ...s,
    endpointCount: eps.length, interactionCount: its.length,
    endpoints: eps,
    interactions: its.map(buildInteractionItem),
  };
});
const globalEps = endpoints.filter((e) => e.primary === "global");
const globalIts = interactions.filter((x) => mapPageLabel(x.page).isGlobal);

const doc = {
  generatedAt: new Date().toISOString(),
  schemaVersion: "1.0.0",
  frontend: {
    shell: "WorkBuddy 实装统一前端壳（index.html 内联完整 CSS/JS + ui-shell.css/js + quick-icon.png）",
    indexBytes: fs.statSync(indexPath).size,
    indexSha256: sha(indexPath),
    clientContractMerged: indexHtml.includes("settingsDriftSection") && indexHtml.includes("tbDriftBadge"),
    settingsOrder: ["客户端契约", "出口代理"],
  },
  pageOrder: SIX.map((s) => `${s.label}(${s.hash})`),
  ownershipRules: {
    common: "模板通用部分：前端壳、通用后端三模式（local/proxy/adapter）、内置适配桥、客户端契约接口、upgrade/install/deep-check 机制",
    adapter: "通用接口下的真实数据与写操作由适配桥对接（buddy-switch/magpie/cockpit 已内置）；其它私有系统通过 project-adapter.json 或 project-adapter.mjs 接真实数据",
    projectTune: "项目专属差异（登录授权方式、专属前端面板/字段、项目私有业务）：写项目自己的 project-adapter.mjs（后端）或 postUpgrade 脚本（前端适配后补丁），模板不内嵌项目特例",
    optional: "项目未开通的能力返回可读 4xx/501，绝不返回假成功",
  },
  pages: pagesOut,
  global: {
    label: "全局/顶栏/公共共用",
    endpointCount: globalEps.length,
    interactionCount: globalIts.length,
    endpoints: globalEps,
    interactions: globalIts.map(buildInteractionItem),
    clientContractExtra: ["/api/client-drift", "/api/client-drift/recheck", "/api/client-drift/rebaseline"],
  },
  acceptance: {
    upgrade: "node \"<模板蓝本>/upgrade.mjs\" \"<目标项目目录>\" [--write-check]",
    deepCheckReadonly: "node \"<模板蓝本>/deep-check.mjs\" --base \"http://127.0.0.1:<port>\" --template-root \"<模板蓝本>\" --project-name \"<品牌名>\"",
    deepCheckWriteRoundtrip: "同上追加 --write（非破坏性往返：测试密钥/分组自建自删、模型启停复原、设置写回原值）",
    selfTest: "node \"<模板蓝本>/tests/self-test.mjs\"",
  },
};

fs.writeFileSync(path.join(ROOT, "backend-contract", "page-map.json"), JSON.stringify(doc, null, 2) + "\n", "utf8");

const md = [
  "# 六大页面拆解与分层交付说明", "",
  `> 生成时间：${doc.generatedAt}（由 \`node tools/build-page-map.mjs\` 从当前磁盘动态生成，勿手改）`,
  `> 统一前端壳：${doc.frontend.shell}；客户端契约合并：${doc.frontend.clientContractMerged ? "已合并（第一分组客户端契约，出口代理第二）" : "未合并"}`, "",
  "## 一、交付分层原则", "",
  "1. **强制前端 1:1、统一前端壳**：模板 `frontend/` 4 资产前置覆盖；`index.html` 只做品牌位替换；旧前端有差异先备份。",
  "2. **通用后端 + 适配接口 + 升级/验收机制**：通用后端拆为六大页模块（`generic-backend/lib/pages/`），薄分发器 `lib/dispatch.mjs` 按页面调度；升级入口 `upgrade.mjs`，六页验收 `deep-check.mjs`。",
  "3. **项目差异归项目自己调试**：登录授权（OAuth / PAT / Token JSON / 手机验证码 / Cookie 导入）、专属面板与字段渲染等，写在项目自己的 `project-adapter.mjs`（后端）与 `postUpgrade` 脚本（前端适配后补丁）里；模板**不内嵌任何项目特例**。", "",
  "## 二、六大页面（按顺序）", "",
  "| 顺序 | 页面 | 前端 hash / tab | 后端模块 | 端点数（含共用） | 交互按钮项数 |",
  "|---|---|---|---|---|---|",
  ...pagesOut.map((p) => `| ${p.order} | ${p.label} | \`${p.hash}\` / \`${p.tab}\` | \`${p.module}\` | ${p.endpointCount} | ${p.interactionCount} |`),
  `| - | 全局/顶栏（公共） | 顶栏与各页共用 | \`generic-backend/lib/pages/common.mjs\` + \`server.mjs\` | ${globalEps.length} | ${globalIts.length} |`,
  "",
];

for (const p of pagesOut) {
  md.push(`## ${p.order}. ${p.label}（${p.hash}）`, "", `- 范围提示：${p.hint}`, `- 后端模块：\`${p.module}\``, "");
  md.push("### 接口与归属", "", "| 方法 | 路径 | 归属层 | 只读探针 | 说明 |", "|---|---|---|---|---|");
  for (const e of p.endpoints) {
    const tag = e.primary !== p.id ? `（主归 ${byLabelLabel(e.primary)}，跨页共用）` : (e.sharedWith.length ? `（共用 ${e.sharedWith.map(byLabelLabel).join("/")}）` : "");
    md.push(`| ${e.method} | \`${e.path}\` | ${e.layer} | ${e.probe ? "是" : "否"} | ${tag || e.contractPage} |`);
  }
  md.push("", "### 交互按钮覆盖", "", "| 交互 ID | 按钮/功能 | reuse | 绑定接口 | 验收标准 |", "|---|---|---|---|---|");
  for (const it of p.interactions) md.push(`| ${it.id} | ${String(it.label).replace(/\|/g, "\\|")} | ${it.reuse} | ${it.endpoints.map((x) => "`" + x + "`").join("<br>") || "纯前端"} | ${String(it.acceptance).replace(/\|/g, "\\|")} |`);
  md.push("");
}

md.push("## 全局 / 顶栏共用", "", "| 方法 | 路径 | 说明 |", "|---|---|---|");
for (const e of globalEps) md.push(`| ${e.method} | \`${e.path}\` | ${e.contractPage} |`);
md.push("", "## 验收命令", "", "```bash", doc.acceptance.upgrade, doc.acceptance.deepCheckReadonly, doc.acceptance.selfTest, "```", "");

fs.writeFileSync(path.join(ROOT, "docs", "PAGE_MAP.md"), md.join("\n"), "utf8");
console.log("page-map.json + docs/PAGE_MAP.md generated:", pagesOut.map((p) => `${p.label}:${p.endpointCount}ep/${p.interactionCount}it`).join(", "), `global:${globalEps.length}ep/${globalIts.length}it`);

function byLabelLabel(id) { return (SIX.find((s) => s.id === id) || { label: "全局" }).label; }
