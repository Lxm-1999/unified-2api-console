#!/usr/bin/env node
/**
 * 蓝本侧车（adapter/local 模式 handleSettings）出口代理订阅「全局控制 /all + 节点支持 + 自动分配」专项测试。
 * - 在 OS Temp 隔离目录运行，不触碰任何真实项目 data/ 或账号。
 * - 使用真实 createPageContext + handleSettings 路由与 mock adapter（内存账号代理表）。
 * - 覆盖：全局字段回显/持久化、非法值 400、跨订阅合并去重、最快延迟优先、每节点上限、容量溢出清理、
 *   手动独立代理保留、删除前孤儿代理清理、autoAssign 只补未分配账号且幂等、单订阅分配用可配 maxPerNode（非写死 5）、
 *   /all/probe 与 /all/refresh 不再 404。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createPageContext } from "../generic-backend/lib/pages/context.mjs";
import { handleSettings } from "../generic-backend/lib/pages/settings.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb_sub_all_test_"));

function createJsonStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return {
    dir,
    readJSON(name, def = null) {
      const p = path.join(dir, name);
      if (!fs.existsSync(p)) return def;
      try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return def; }
    },
    writeJSON(name, val) {
      const p = path.join(dir, name);
      const tmp = p + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(val, null, 2));
      fs.renameSync(tmp, p);
    },
  };
}

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed++;
  console.log(`PASS ${passed} ${msg}`);
}

function node(id, url, latencyMs, healthy = true) {
  return { id, name: id, protocol: "http", host: url.replace(/^https?:\/\//, "").split(":")[0], port: Number(url.split(":").pop()), url, maskedUrl: url, latencyMs, healthy };
}

async function main() {
  const store = createJsonStore(path.join(tmpDir, "store"));
  // 内存账号池
  const accounts = [
    { slotId: "a1", proxyUrl: "", enabled: true },
    { slotId: "a2", proxyUrl: "", enabled: true },
    { slotId: "a3", proxyUrl: "", enabled: true },
    { slotId: "a4", proxyUrl: "", enabled: true },
    { slotId: "a5", proxyUrl: "", enabled: true },
    { slotId: "a6", proxyUrl: "", enabled: true },
    { slotId: "mManual", proxyUrl: "http://manual-outside:9000", enabled: true },
    { slotId: "aOff", proxyUrl: "", enabled: false },
  ];
  const adapter = {
    capabilities: { proxyAssign: true },
    async getQuota() {
      return { allAccounts: accounts.map((a) => ({ ...a })), lbStrategy: "quota-first" };
    },
    async applyProxyAssignment(slotId, proxyUrl) {
      const t = accounts.find((a) => a.slotId === slotId);
      if (!t) return { status: 404, body: { error: { message: "账号不存在" } } };
      t.proxyUrl = proxyUrl || "";
      return { status: 200, body: { ok: true } };
    },
  };
  const ctx = createPageContext({ rootDir: tmpDir, config: {}, store, getAdapter: () => adapter, localGateway: null });
  const call = (method, p, body = null) => handleSettings(ctx, { method, path: p, body });

  const mkSubs = () => {
    const subs = [
      {
        id: "subA", name: "A", url: "", content: "local", maskedUrl: "",
        nodes: [
          node("nSlow", "http://node-slow:8004", 50, true),
          node("nShared", "http://node-fast1:8001", 20, true), // 与 subB 重复 URL，测跨订阅去重
          node("nBad", "http://node-bad:8009", 5, false),
        ],
        skipped: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), assignedProxies: {},
      },
      {
        id: "subB", name: "B", url: "", content: "local", maskedUrl: "",
        nodes: [
          node("nFast3", "http://node-fast2:8002", 30, true),
          node("nSharedB", "http://node-fast1:8001", 25, true), // 同 URL 不同延迟，去重保留先见者
          node("nFast2", "http://node-fast3:8003", 40, true),
        ],
        skipped: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), assignedProxies: {},
      },
    ];
    store.writeJSON("proxy-subscriptions.json", subs);
  };

  try {
    mkSubs();

    // 1. 默认全局字段与列表
    const g0 = await call("GET", "/v1/admin/proxy/subscriptions");
    ok(g0.ok === true && g0.subscriptions.length === 2, "GET 列表返回 2 个订阅");
    ok(g0.maxPerNode === 3 && g0.autoRefreshMinutes === 30 && g0.autoAssign === false, "默认全局配置 maxPerNode=3 refreshMinutes=30 autoAssign=false");

    // 2. PATCH 非法值全部 400 且不改变状态
    for (const bad of [{ maxPerNode: 0 }, { maxPerNode: 101 }, { maxPerNode: 1.5 }, { refreshMinutes: -1 }, { refreshMinutes: 1441 }, { autoAssign: "true" }]) {
      const r = await call("PATCH", "/v1/admin/proxy/subscriptions/all", bad);
      ok(r.status === 400 && r.body?.ok === false, `非法 PATCH ${JSON.stringify(bad)} 返回 400`);
    }
    const gAfterBad = await call("GET", "/v1/admin/proxy/subscriptions");
    ok(gAfterBad.maxPerNode === 3 && gAfterBad.autoAssign === false, "非法 PATCH 未污染真实配置");

    // 3. PATCH 合法持久化
    const gp = await call("PATCH", "/v1/admin/proxy/subscriptions/all", { maxPerNode: 2, refreshMinutes: 10 });
    ok(gp.maxPerNode === 2 && gp.autoRefreshMinutes === 10 && gp.subscriptions.length === 2, "PATCH 合法配置返回更新后的全局字段与订阅列表");
    ok(readFileMaxPerNode() === 2, "配置落盘 proxy-sub-prefs.json 持久化");
    function readFileMaxPerNode() { return store.readJSON("proxy-sub-prefs.json", {}).maxPerNode; }

    // 4. 跨订阅全局分配（nodeIds 过滤掉慢节点，只选 3 个最快健康节点测上限）
    const ap = await call("POST", "/v1/admin/proxy/subscriptions/all/apply", {
      scope: "unproxied", nodeIds: ["nShared", "nSharedB", "nFast3", "nFast2"], // 只选 3 个最快健康节点（排除 nSlow/nBad）；nSharedB 同 URL 验证跨订阅只分配一次
    });
    // 注意：idFilter 按节点 id 过滤，nShared 与 nSharedB id 不同但 url 相同 → 在 allNodes 已按 url 去重（只保留 subA 的 nShared）。
    // 因此健康选中节点：nShared(20ms, url1), nFast3(30ms, url2), nFast2(40ms, url3) → 3 节点 × maxPerNode=2 = 容量 6。
    ok(ap.status === undefined && ap.ok === true, "/all/apply 正常返回 200 结果（不再 404）");
    ok(ap.affected === 6 && ap.unassigned === 0 && ap.maxPerNode === 2, `6 个未代理账号全部完成分配 affected=6（实际 ${ap.affected}）`);
    const proxyOf = (sid) => accounts.find((a) => a.slotId === sid).proxyUrl;
    const managedUrls = ["http://node-fast1:8001", "http://node-fast2:8002", "http://node-fast3:8003"];
    const assignedProxies = ["a1", "a2", "a3", "a4", "a5", "a6"].map(proxyOf);
    ok(assignedProxies.every((u) => managedUrls.includes(u)), "分配的全是健康订阅节点 URL（坏节点 nBad 与慢节点 nSlow 未用）");
    const counts = {};
    for (const u of assignedProxies) counts[u] = (counts[u] || 0) + 1;
    ok(Object.values(counts).every((c) => c <= 2), "每个节点分配数不超过 maxPerNode=2");
    ok(counts["http://node-fast1:8001"] >= 2 && counts["http://node-slow:8004"] === undefined, "优先使用低延迟最快节点");
    ok(proxyOf("mManual") === "http://manual-outside:9000" && proxyOf("aOff") === "", "scope=unproxied 不动手动代理与禁用账号");

    // 5. 账号少于节点时单账号单节点（maxPerNode=3，但只给 2 个账号分配）
    for (const id of ["a1", "a2", "a3", "a4", "a5", "a6"]) accounts.find((a) => a.slotId === id).proxyUrl = "";
    await call("PATCH", "/v1/admin/proxy/subscriptions/all", { maxPerNode: 3 });
    const apFew = await call("POST", "/v1/admin/proxy/subscriptions/all/apply", { scope: "unproxied", slotIds: ["a1", "a2"] });
    ok(apFew.affected === 2 && proxyOf("a1") !== proxyOf("a2"), "账号少于节点时默认一账号一节点（即使每节点上限为 3）");

    // 6. 调低节点支持后 apply 清理超容量受管代理（保留手动独立代理）
    await call("PATCH", "/v1/admin/proxy/subscriptions/all", { maxPerNode: 3 });
    for (const id of ["a1", "a2", "a3", "a4", "a5", "a6"]) accounts.find((a) => a.slotId === id).proxyUrl = "";
    const apFirst = await call("POST", "/v1/admin/proxy/subscriptions/all/apply", { scope: "enabled" });
    ok(apFirst.affected === 7, "先按 maxPerNode=3 满配 7 个 enabled 账号都带上受管代理");
    await call("PATCH", "/v1/admin/proxy/subscriptions/all", { maxPerNode: 1 });
    const apCap = await call("POST", "/v1/admin/proxy/subscriptions/all/apply", { scope: "enabled" });
    // 容量 = 4 个健康节点（fast1, fast2, fast3, slow；bad 不健康不算）× 1 = 4；7 个目标全部原先带受管代理 → 溢出 3 个全部清理。
    ok(apCap.maxAccounts === 4 && apCap.unassigned === 3 && apCap.affected === 4, `容量按 maxPerNode=1 × 健康节点数计算（affected=${apCap.affected}, unassigned=${apCap.unassigned}）`);
    ok(apCap.clearedOverflow === 3, `超容量且带受管代理的 3 个溢出账号代理被精准清理（实际 ${apCap.clearedOverflow}）`);

    // 7. 取消全部分配保留手动独立代理
    accounts.find((a) => a.slotId === "mManual").proxyUrl = "http://manual-outside:9000";
    const cl = await call("POST", "/v1/admin/proxy/subscriptions/all/clear", {});
    ok(typeof cl.cleared === "number" && cl.cleared >= 1 && Array.isArray(cl.subscriptions), "/all/clear 返回 cleared 与最新 subscriptions");
    ok(proxyOf("mManual") === "http://manual-outside:9000", "外部手动独立代理未被全局取消误伤");
    ok(["a1", "a2", "a3", "a4", "a5", "a6"].every((id) => proxyOf(id) === ""), "取消分配后所有受管订阅节点代理已清空");

    // 8. autoAssign 只补「启用且未分配代理」账号、不动手动代理、幂等
    mkSubs();
    for (const a of accounts) a.proxyUrl = "";
    accounts.find((a) => a.slotId === "mManual").proxyUrl = "http://manual-outside:9000";
    accounts.find((a) => a.slotId === "a2").proxyUrl = "http://already-node:7000"; // 已有任意独立代理的不动
    const aa = await call("PATCH", "/v1/admin/proxy/subscriptions/all", { autoAssign: true, maxPerNode: 3 });
    ok(aa.autoAssign === true && aa.autoAssigned === 5, `开启 autoAssign 立即补齐 5 个未代理账号（1 手动+1 已有代理+1 禁用均跳过，实际 ${aa.autoAssigned}）`);
    ok(proxyOf("mManual") === "http://manual-outside:9000", "autoAssign 保留手动独立代理");
    ok(proxyOf("a2") === "http://already-node:7000", "autoAssign 保留账号已有的其他独立代理");
    ok(proxyOf("aOff") === "", "autoAssign 不碰禁用账号");
    accounts.push({ slotId: "aNew", proxyUrl: "", enabled: true });
    const aa2 = await call("PATCH", "/v1/admin/proxy/subscriptions/all", { autoAssign: true });
    ok(aa2.autoAssigned === 1 && !!proxyOf("aNew"), "新加入账号后 autoAssign 只补新号 1 个，幂等不重复分配旧号");
    accounts.pop();

    // 9. 单订阅 apply 也遵循可配 maxPerNode（默认 3，不写死 5）
    await call("PATCH", "/v1/admin/proxy/subscriptions/all", { maxPerNode: 1, autoAssign: false });
    for (const id of ["a1", "a2", "a3", "a4", "a5", "a6"]) accounts.find((a) => a.slotId === id).proxyUrl = "http://node-fast1:8001"; // 预置 subA 受管节点代理
    accounts.find((a) => a.slotId === "mManual").proxyUrl = "http://manual-outside:9000";
    const subA = store.readJSON("proxy-subscriptions.json", []).find((s) => s.id === "subA");
    ok(subA.nodes.filter((n) => n.healthy === true).length === 2, "subA 有 2 个健康节点");
    const apOne = await call("POST", "/v1/admin/proxy/subscriptions/subA/apply", { scope: "enabled" });
    ok(apOne.maxPerNode === 1 && apOne.affected === 2 && apOne.clearedOverflow === 4, `单订阅 apply 使用 maxPerNode=1 上限并清溢出（affected=${apOne.affected}, clearedOverflow=${apOne.clearedOverflow}）`);
    ok(proxyOf("mManual") === "http://manual-outside:9000", "单订阅 apply 溢出账号的手动外部代理不被误清");

    // 10. /all/probe 与 /all/refresh 不再 404（content 无 URL 订阅 refresh 返回 refreshed=0 且不丢旧节点）
    const pr = await call("POST", "/v1/admin/proxy/subscriptions/all/probe", {});
    ok(pr.status === undefined && Array.isArray(pr.subscriptions) && typeof pr.maxPerNode === "number", "POST /all/probe 返回 200 与列表全局字段");
    const rf = await call("POST", "/v1/admin/proxy/subscriptions/all/refresh", {});
    ok(rf.status === undefined && typeof rf.refreshed === "number" && Array.isArray(rf.subscriptions), "POST /all/refresh 返回 refreshed 计数与列表（不 404）");
    ok(rf.subscriptions.length === 2 && rf.subscriptions.every((s) => s.nodeCount > 0), "刷新失败订阅保留原有节点不清空");

    // 11. 单订阅删除先清孤儿代理；DELETE /all 先清代理再删全部订阅
    mkSubs();
    for (const id of ["a1", "a2", "a3", "a4", "a5", "a6", "aOff"]) accounts.find((a) => a.slotId === id).proxyUrl = "";
    accounts.find((a) => a.slotId === "mManual").proxyUrl = "http://manual-outside:9000";
    await call("PATCH", "/v1/admin/proxy/subscriptions/all", { maxPerNode: 2, autoAssign: false });
    await call("POST", "/v1/admin/proxy/subscriptions/all/apply", { scope: "unproxied" });
    ok(["a1", "a2", "a3", "a4", "a5", "a6"].some((id) => proxyOf(id) !== ""), "DELETE 测试前已分配一批订阅代理");
    accounts.find((a) => a.slotId === "mManual").proxyUrl = "http://manual-outside:9000";
    const delOne = await call("DELETE", "/v1/admin/proxy/subscriptions/subA", null);
    ok(delOne.status === undefined && delOne.subscriptions.length === 1 && delOne.subscriptions[0].id === "subB", "删除单个订阅成功且只剩余 subB");
    const delAll = await call("DELETE", "/v1/admin/proxy/subscriptions/all", null);
    ok(delAll.status === undefined && delAll.subscriptions.length === 0 && delAll.subscriptions && delAll.maxPerNode === 2, "DELETE /all 返回空列表与全局字段");
    ok(["a1", "a2", "a3", "a4", "a5", "a6"].every((id) => proxyOf(id) === ""), "DELETE /all 已同步清除全部订阅分配的账号代理（零孤儿代理）");
    ok(proxyOf("mManual") === "http://manual-outside:9000", "DELETE /all 完整保留外部手动独立代理");

    // 12. 持久化重读验证
    const gFinal = await call("GET", "/v1/admin/proxy/subscriptions");
    ok(gFinal.maxPerNode === 2 && gFinal.autoRefreshMinutes === 10, "新请求读取持久化 prefs 保持 maxPerNode=2 refreshMinutes=10");

    console.log(`\nPROXY-SUBS-GLOBAL SELF-TEST SUMMARY: ${passed} passed / 0 failed`);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((e) => {
  console.error("FAIL:", e?.stack || e);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
