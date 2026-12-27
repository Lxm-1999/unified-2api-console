// 验证：一体化打磨章程进入自包含缓存、AGENTS 钩子包含打磨闭环指引且保持幂等、蓝本入口规则自洽。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { syncEmbeddedBlueprint } from "../install.mjs";
import { ensureAgentsMd } from "../upgrade.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log("  PASS", msg); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bp-playbook-test-"));
try {
  // 1. 蓝本 AGENTS.md 与 Playbook 关键条款自洽
  const agents = fs.readFileSync(path.join(ROOT, "AGENTS.md"), "utf8");
  const playbook = fs.readFileSync(path.join(ROOT, "docs", "AUTONOMOUS_UPGRADE_PLAYBOOK.md"), "utf8");
  ok(agents.includes("无附加文本指令") && agents.includes("AUTONOMOUS_UPGRADE_PLAYBOOK.md"), "蓝本 AGENTS 含无文本附件触发规则与 Playbook 引用");
  ok(agents.includes("不限制原项目技术栈") && playbook.includes("从「总览」开始逐页打磨微循环"), "规则含不限技术栈通用后端与从总览逐页打磨策略");
  ok(playbook.includes('"postUpgrade": ["project-post-upgrade.mjs"') && playbook.includes("不带 `node ` 前缀"), "Playbook 写明 postUpgrade 脚本路径格式（不带 node 前缀）");

  // 2. syncEmbeddedBlueprint 把 Playbook 复制进项目内嵌缓存
  syncEmbeddedBlueprint(ROOT, tmp, false);
  const cachedPlaybook = path.join(tmp, "tools", "blueprint", "docs", "AUTONOMOUS_UPGRADE_PLAYBOOK.md");
  ok(fs.existsSync(cachedPlaybook) && fs.readFileSync(cachedPlaybook, "utf8") === playbook, "自包含缓存包含逐字节一致的 AUTONOMOUS_UPGRADE_PLAYBOOK.md");

  // 3. 跑项目内嵌 upgrade.mjs（--dry-run 之外的 no-start 真实落地，不启动常驻服务）两次，验证 AGENTS 钩子与幂等
  const upgradeScript = path.join(tmp, "tools", "blueprint", "upgrade.mjs");
  for (let round = 1; round <= 2; round++) {
    const r = spawnSync(process.execPath, [upgradeScript, tmp, "--name", "HookProbe", "--mode", "local", "--no-start", "--json"], { cwd: tmp, encoding: "utf8", timeout: 120000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
    ok(r.status === 0, `第 ${round} 次内嵌缓存离线升级落地成功（--no-start）`);
    if (round === 1) fs.writeFileSync(path.join(tmp, "_agents_round1.txt"), fs.readFileSync(path.join(tmp, "AGENTS.md"), "utf8"));
  }
  const a1 = fs.readFileSync(path.join(tmp, "_agents_round1.txt"), "utf8");
  const a2 = fs.readFileSync(path.join(tmp, "AGENTS.md"), "utf8");
  ok(a1 === a2, "AGENTS.md 钩子二次升级完全幂等");
  ok(a1.includes("tools/blueprint/upgrade.mjs") && a1.includes("AUTONOMOUS_UPGRADE_PLAYBOOK.md"), "AGENTS 钩子同时指向稳定升级入口与打磨章程");
  ok((a1.match(/unified-upgrade-hook:start/g) || []).length === 1 && (a1.match(/unified-upgrade-hook:end/g) || []).length === 1, "AGENTS 钩子标记唯一");
  ok(!a1.includes(ROOT), "AGENTS 钩子未写死外部模板绝对路径");

  // 防回归：残留的锁版标题段紧邻真实路径新块时，不被窗口内 scriptPath 干扰漏清
  {
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), "bp-realpath-hook-"));
    const realScript = path.join(d2, "tools", "blueprint", "upgrade.mjs").replace(/\\/g, "/");
    const broken = [
      "## 统一升级指令（输入「升级」即无条件执行）", "", "当用户输入「升级」时直接执行项目专属入口（不改动公共模板蓝本）：", "",
      "```bash", "", "```", "", "该命令自动完成：前端按 `.pinned/frontend` 强制恢复，输出 `UPGRADE_REPORT.md` / `UPGRADE_REPORT.json`。", "", "",
      "<!-- unified-upgrade-hook:start -->", "## 统一升级指令（用户输入「升级」两字即无条件执行）", "", "当用户输入「升级」或「更新」时直接执行：", "",
      "```bash", `node "${realScript}" "${d2.replace(/\\/g, "/")}"`, "```", "", "<!-- unified-upgrade-hook:end -->", "",
    ].join("\n");
    fs.writeFileSync(path.join(d2, "AGENTS.md"), broken);
    ensureAgentsMd(d2, d2, realScript);
    const cleaned = fs.readFileSync(path.join(d2, "AGENTS.md"), "utf8");
    ok(!cleaned.includes(".pinned") && !cleaned.includes("```bash\n```") && (cleaned.match(/unified-upgrade-hook:start/g) || []).length === 1, "real-scriptPath-adjacent: 紧邻真实新块的旧锁版残留段被完整清除且新块唯一");
    fs.rmSync(d2, { recursive: true, force: true });
  }

  console.log(`\nUPGRADE-PLAYBOOK-HOOK SUMMARY: ${passed} passed / 0 failed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
