// 挑毛病审查专项测试：验证自适应升级在「旧锁版回滚陷阱」与「GitHub Python 跨技术栈原后端保留」下的端到端正确性。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { brandIndexHtml } from "../brand.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UPGRADE = path.join(ROOT, "upgrade.mjs");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bp-adaptive-qa-"));
let passed = 0;
const children = [];

function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log("  PASS", msg); }

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

function cleanEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.ELECTRON_RUN_AS_NODE = "1";
  return env;
}

function runUpgrade(args) {
  const r = spawnSync(process.execPath, [UPGRADE, ...args], { cwd: tmpRoot, encoding: "utf8", timeout: 180000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  if (r.status !== 0) throw new Error("upgrade failed: " + (r.stderr || r.stdout).slice(-1500));
  return r.stdout;
}

async function waitHttp(url, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (r.status > 0) return r;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("HTTP not ready: " + url);
}

async function testLegacyPinnedRollback() {
  console.log("\n[场景 A] 含 .pinned 旧快照 + project-upgrade.mjs 锁版回滚陷阱 + 非标准旧 AGENTS 钩子");
  const target = path.join(tmpRoot, "intl-like-pinned");
  fs.mkdirSync(path.join(target, ".pinned", "frontend"), { recursive: true });
  fs.mkdirSync(path.join(target, "web"), { recursive: true });
  fs.writeFileSync(path.join(target, ".pinned", "frontend", "index.html"), "<html><body>OLD_PINNED_12_26_UI</body></html>");
  fs.writeFileSync(path.join(target, "web", "index.html"), "<html><body>OLD_USER_UI</body></html>");
  const fakePinnedScript = [
    "import fs from 'node:fs';",
    "fs.copyFileSync('.pinned/frontend/index.html', 'web/index.html');",
    "console.log('rolled back to pinned');",
  ].join("\n");
  fs.writeFileSync(path.join(target, "project-upgrade.mjs"), fakePinnedScript);

  const legacyAgents = [
    "<!-- unified-upgrade-hook -->",
    "## 统一升级指令（输入「升级」即无条件执行）",
    "",
    "当用户在本项目输入「升级」时，直接执行本项目专属入口：",
    "",
    "```bash",
    'node "' + target.replace(/\\/g, "/") + '/project-upgrade.mjs"',
    "```",
    "",
    "该命令自动完成：前端 4 资产按 `.pinned/frontend` 强制恢复，输出 `UPGRADE_REPORT.md` / `UPGRADE_REPORT.json`。",
    "",
    "## 其它项目说明",
    "",
    "请勿删除此段项目自定义说明。",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(target, "AGENTS.md"), legacyAgents);
  // 随机分配端口写入旧配置，防与本机其它服务冲突
  const port = await freePort();
  fs.writeFileSync(path.join(target, "console.config.json"), JSON.stringify({ port, mode: "local", name: "PinnedTrap" }) + "\n");

  runUpgrade([target, "--name", "PinnedTrap", "--no-start"]);

  ok(!fs.existsSync(path.join(target, "project-upgrade.mjs")), "根目录锁版脚本 project-upgrade.mjs 已被自动移走隔离");
  const backupsDir = path.join(target, "backups");
  const pinnedBakDirs = fs.readdirSync(backupsDir).filter((d) => d.startsWith("pinned-legacy-"));
  ok(pinnedBakDirs.length >= 1 && fs.existsSync(path.join(backupsDir, pinnedBakDirs[0], "project-upgrade.mjs")), "锁版脚本已完整归档到 backups/pinned-legacy-*（未删除）");

  const expectedHtml = brandIndexHtml(fs.readFileSync(path.join(ROOT, "frontend", "index.html"), "utf8"), "PinnedTrap");
  const actualHtml = fs.readFileSync(path.join(target, "web", "index.html"), "utf8");
  ok(actualHtml === expectedHtml && !actualHtml.includes("OLD_PINNED"), "前端被强制覆盖为最新蓝本基底（仅品牌位替换），非 .pinned 旧版");

  const ag1 = fs.readFileSync(path.join(target, "AGENTS.md"), "utf8");
  ok(!ag1.includes("<!-- unified-upgrade-hook -->") && !ag1.includes(".pinned/frontend") && !ag1.includes("```bash\n```"), "AGENTS 旧锁版标记与说明段已彻底清理（无残留空代码块）");
  ok((ag1.match(/unified-upgrade-hook:start/g) || []).length === 1 && (ag1.match(/unified-upgrade-hook:end/g) || []).length === 1, "AGENTS 新升级钩子标记唯一");
  ok(ag1.includes("请勿删除此段项目自定义说明"), "AGENTS 中项目自有说明章节被完整保留");

  runUpgrade([target, "--no-start"]);
  const html2 = fs.readFileSync(path.join(target, "web", "index.html"), "utf8");
  const ag2 = fs.readFileSync(path.join(target, "AGENTS.md"), "utf8");
  ok(html2 === expectedHtml && ag2 === ag1, "第二次无参升级幂等：前端仍为最新版不回滚，AGENTS 字节不变");
}

async function testPythonProjectCrossStack() {
  console.log("\n[场景 B] 模拟从 GitHub 拉取的 Python 项目：原后端源码不动，通用模块覆盖 + 接口桥接");
  const target = path.join(tmpRoot, "github-python-app");
  fs.mkdirSync(target, { recursive: true });
  const pyPort = await freePort();
  const consolePort = await freePort();
  const pyCode = [
    "import http.server, json",
    "class H(http.server.BaseHTTPRequestHandler):",
    "    def do_GET(self):",
    "        if self.path.startswith('/health'): body = {'ok': True, 'lang': 'python'}; code = 200",
    "        elif self.path.startswith('/api/items'): body = {'items': [{'id': 'py-1', 'name': 'Alpha'}, {'id': 'py-2', 'name': 'Beta'}, {'id': 'py-3', 'name': 'Gamma'}]}; code = 200",
    "        else: body = {}; code = 404",
    "        data = json.dumps(body).encode()",
    "        self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(data))); self.end_headers(); self.wfile.write(data)",
    "    def log_message(self, *a): pass",
    `http.server.ThreadingHTTPServer(('127.0.0.1', ${pyPort}), H).serve_forever()`,
  ].join("\n");
  const pyFile = path.join(target, "app.py");
  fs.writeFileSync(pyFile, pyCode);
  const pyShaBefore = fs.readFileSync(pyFile, "utf8");

  const pyProc = spawn("python", [pyFile], { cwd: target, stdio: "ignore" });
  children.push(pyProc);
  await waitHttp(`http://127.0.0.1:${pyPort}/health`);

  runUpgrade([target, "--name", "PyApp", "--mode", "local", "--port", String(consolePort), "--no-start"]);
  ok(fs.readFileSync(pyFile, "utf8") === pyShaBefore, "原 Python 后端 app.py 字节级零改动（后端语言与业务不被改写）");

  fs.writeFileSync(path.join(target, "project-adapter.mjs"), [
    `const PY = "http://127.0.0.1:${pyPort}";`,
    "export default function createProjectAdapter() {",
    "  return {",
    "    async handleCustom(method, p) {",
    "      if (p === '/api/project-items' && method === 'GET') {",
    "        const r = await fetch(PY + '/api/items');",
    "        const data = await r.json();",
    "        return { status: 200, body: { ok: true, source: 'python-native', items: data.items } };",
    "      }",
    "      return null;",
    "    }",
    "  };",
    "}",
  ].join("\n"));

  const sidecar = spawn(process.execPath, [path.join(target, "generic-backend", "server.mjs"), "--root", target, "--port", String(consolePort)], { cwd: target, stdio: "ignore", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  children.push(sidecar);
  await waitHttp(`http://127.0.0.1:${consolePort}/health`);

  const bridged = await (await fetch(`http://127.0.0.1:${consolePort}/api/project-items`)).json();
  ok(bridged.ok && bridged.source === "python-native" && bridged.items.length === 3 && bridged.items[1].name === "Beta", "侧车通过 project-adapter.mjs 桥接到真实 Python 后端数据（3 个条目）");

  const contractRun = spawnSync(process.execPath, [path.join(ROOT, "backend-contract", "check-contract.mjs"), "--base", `http://127.0.0.1:${consolePort}`], { encoding: "utf8", timeout: 90000 });
  ok(contractRun.status === 0 && contractRun.stdout.includes("19 通过 / 0 失败"), "桥接后通用契约探针 19/19 全过");
}

try {
  await testLegacyPinnedRollback();
  await testPythonProjectCrossStack();
  console.log(`\nADAPTIVE-UPGRADE-LOCKS SUMMARY: ${passed} passed / 0 failed`);
} catch (e) {
  console.error("FAIL:", e.message);
  process.exitCode = 1;
} finally {
  for (const c of children) { try { c.kill("SIGKILL"); } catch { /* ignore */ } }
  // Windows 确保进程退出后再清目录
  await new Promise((r) => setTimeout(r, 600));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
