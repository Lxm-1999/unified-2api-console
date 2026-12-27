#!/usr/bin/env node
/**
 * 统一升级器（无交互、纯 Node、不依赖 PowerShell）——对任意项目目录执行「升级」：
 *   1) 自动判定运行模式：native-direct（原生已服务统一前端且带客户端契约接口）/ proxy（侧车代理原生）/ adapter（buddy-switch / magpie / cockpit）/ local（零依赖本地真实网关后端）；
 *   2) 前置强制覆盖统一前端 web/（旧前端有差异先备份到 backups/blueprint-*）、同步 backend-contract/ 与 generic-backend/（保留 data/ 与 project-adapter.mjs）；
 *   3) 固定控制台端口（沿用 console.config.json.port；被外部进程占用才换，原子端口预留防多项目并发升级抢同一端口；子进程绑定失败自动重选重试）；
 *   4) 严格隔离：绝不杀非本项目进程、绝不借别的项目引擎端口；只停经身份核对的本项目侧车；
 *   5) 项目级互斥锁 .upgrade.lock 防同一项目并发升级互踩；
 *   6) 自包含缓存 tools/blueprint/：AGENTS.md 钩子指向项目内稳定路径，模板移动/换机后仍可独立复跑（原模板在则自动拉最新）；
 *   7) 动态运行 check-contract（不写死 total）+ deep-check 六页只读校验（顺序：基础静态 → 总览 → 号池 → 日志 → 模型 → 网关 → 设置）→ UPGRADE_REPORT.md/.json。
 *
 * 用法：
 *   node upgrade.mjs [项目目录] [--mode auto|local|proxy|adapter] [--port N] [--upstream URL] [--adapter-kind KIND] [--no-start] [--write-check] [--dry-run] [--json] [--template-root <模板根>]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyTemplateToProject, getExpectedFrontend, isTemplateRoot, normPath, isPathInside, readJson, readJsonState, sha256Buf, sha256File, syncEmbeddedBlueprint, embeddedBlueprintDir, FRONTEND_FILES } from "./install.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROTECTED_PORTS = new Set([40789, 40790, 3425, 3456, 8378, 11301, 11302, 11303, 11304, 11305, 11306, 11307, 11308, 12122, 12123, 12125, 57891, 57892, 57893, 57894, 57895, 57896, 57897, 57898]);
const CONSOLE_MARKER = "workbuddy-unified-console";
const SCOPE_RE = /^(?:wb|trae|qoder)-(?:cn|global)$/;
const EXT_PROVIDERS = new Set(["doubao", "loomy", "raccoon"]);
const RESERVE_DIR = path.join(os.tmpdir(), "blueprint-port-reservations");
const HOSTNAME = os.hostname();
// 本次开机时刻（留 60s 余量吸收 uptime 取整误差）：早于开机时间创建的锁/预留必属上一次断电前的死进程
const BOOT_MS = Date.now() - Math.floor(os.uptime() * 1000) - 60000;

function arg(argv, name, fallback) {
  const i = argv.indexOf("--" + name);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith("--" + name + "="));
  return eq ? eq.slice(name.length + 3) : fallback;
}
const hasFlag = (argv, n) => argv.includes("--" + n);

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e && e.code === "EPERM"; }
}
function cleanChildEnv() {
  const env = { ...process.env, NODE_OPTIONS: "" };
  // 若当前进程本身是 Electron 以 ELECTRON_RUN_AS_NODE 运行（process.execPath 指向 electron.exe），子进程必须保留该变量才是 Node
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  else delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function isStaleStamp(stampIso, mtimeMs) {
  const t = Date.parse(stampIso || "") || mtimeMs || 0;
  return !t || t < BOOT_MS;
}

/** 项目级互斥锁：同一项目同时只跑一个升级；死进程锁/断电残留锁/跨机器残留锁自动原子回收，进程退出自动释放。 */
async function acquireProjectLock(targetDir, maxWaitMs = 180000) {
  const lockPath = path.join(targetDir, ".upgrade.lock");
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, hostname: HOSTNAME, startedAt: new Date().toISOString() })); } finally { fs.closeSync(fd); }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          const cur = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (Number(cur.pid) === process.pid && cur.hostname === HOSTNAME) fs.unlinkSync(lockPath);
        } catch { /* 锁已被自己或外部清理 */ }
      };
      process.on("exit", release);
      return release;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let stole = false;
      try {
        const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        const age = Date.now() - (Date.parse(info.startedAt || "") || 0);
        const pid = Number(info.pid);
        // 其它机器写入的锁（共享目录/拷贝目录）、断电前遗留（早于本次开机，防 PID 复用误判）、死 PID、超龄锁均视为死锁
        const foreignHost = info.hostname && info.hostname !== HOSTNAME;
        const preBoot = isStaleStamp(info.startedAt, fs.statSync(lockPath).mtimeMs);
        if (foreignHost || preBoot || !Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid) || age > 20 * 60 * 1000) {
          const stale = `${lockPath}.stale-${process.pid}-${Date.now()}`;
          try { fs.renameSync(lockPath, stale); fs.unlinkSync(stale); stole = true; } catch { /* 被别人抢先 */ }
          if (stole) continue;
        }
      } catch {
        // 锁文件损坏且非刚创建（>10s）则原子改名清理
        try {
          if (Date.now() - fs.statSync(lockPath).mtimeMs > 10000) {
            const stale = `${lockPath}.stale-${process.pid}-${Date.now()}`;
            try { fs.renameSync(lockPath, stale); fs.unlinkSync(stale); continue; } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
      if (Date.now() >= deadline) throw new Error(`另一个升级任务正在运行（.upgrade.lock 等待超时）：${targetDir}`);
      await new Promise((r) => setTimeout(r, 600));
    }
  }
}

/** 原子端口预留：多项目并发升级时防止两个进程同时选中同一端口；确认侧车监听后释放预留（此后由 console.config.json 持久持有）。 */
function isStaleReservation(r) {
  if (!r || typeof r !== "object") return true;
  if (r.hostname && r.hostname !== HOSTNAME) return true;
  if (isStaleStamp(r.at, 0)) return true;
  return !isPidAlive(r.pid) || Date.now() - (Date.parse(r.at || "") || 0) > 15 * 60 * 1000;
}
function cleanReservations() {
  try {
    fs.mkdirSync(RESERVE_DIR, { recursive: true });
    for (const f of fs.readdirSync(RESERVE_DIR)) {
      if (!f.endsWith(".json")) continue;
      const p = path.join(RESERVE_DIR, f);
      try {
        const r = JSON.parse(fs.readFileSync(p, "utf8"));
        if (isStaleReservation(r)) fs.unlinkSync(p);
      } catch { try { fs.unlinkSync(p); } catch {} }
    }
  } catch { /* ignore */ }
}
function writeReservationFile(f, port, targetDir) {
  const fd = fs.openSync(f, "wx");
  try { fs.writeSync(fd, JSON.stringify({ port, pid: process.pid, hostname: HOSTNAME, root: targetDir, at: new Date().toISOString() })); } finally { fs.closeSync(fd); }
}
function tryReservePort(port, targetDir) {
  try {
    fs.mkdirSync(RESERVE_DIR, { recursive: true });
    cleanReservations();
    const f = path.join(RESERVE_DIR, `${port}.json`);
    try {
      writeReservationFile(f, port, targetDir);
      return f;
    } catch (e) {
      if (e.code === "EEXIST") {
        try {
          const cur = JSON.parse(fs.readFileSync(f, "utf8"));
          const stale = isStaleReservation(cur);
          if (stale || normPath(cur.root) === normPath(targetDir)) {
            fs.unlinkSync(f);
            writeReservationFile(f, port, targetDir);
            return f;
          }
        } catch { /* ignore */ }
      }
      return null;
    }
  } catch { return null; }
}
function releaseReservation(file) { try { if (file) fs.unlinkSync(file); } catch { /* ignore */ } }

async function fetchJson(url, ms = 1500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { method: "GET", headers: { "X-Console-CSRF": "1", Accept: "application/json", Connection: "close" }, signal: ctrl.signal });
    const text = await r.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { /* non-json */ }
    return { status: r.status, ok: r.ok, data, text, headers: r.headers };
  } catch (e) {
    return { status: 0, ok: false, data: null, text: "", error: e && e.message ? e.message : String(e) };
  } finally { clearTimeout(t); }
}
async function fetchText(url, ms = 1500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { "X-Console-CSRF": "1", Accept: "text/html,*/*" }, signal: ctrl.signal, redirect: "manual" });
    const buf = Buffer.from(await r.arrayBuffer());
    return { status: r.status, buf, headers: r.headers };
  } catch { return { status: 0, buf: Buffer.alloc(0), headers: null }; } finally { clearTimeout(t); }
}
function isPortFree(port) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.once("listening", () => s.close(() => resolve(true)));
    try { s.listen(p, "127.0.0.1"); } catch { resolve(false); }
  });
}
/** 解析本机 TCP LISTENING 表：返回监听端口集合与 port->pid 映射（兼容 0.0.0.0 / [::] 监听）。 */
function tcpListenTable() {
  const ports = new Set(), pidByPort = new Map();
  try {
    const out = spawnSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", timeout: 8000, env: cleanChildEnv(), windowsHide: true }).stdout || "";
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
      if (m) { const p = Number(m[2]); ports.add(p); if (!pidByPort.has(p)) pidByPort.set(p, Number(m[3])); }
    }
  } catch { /* ignore */ }
  return { ports, pidByPort };
}

function portsFromScripts(dir) {
  const found = new Set();
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => {
      const lf = f.toLowerCase();
      if (lf === "start-unified-console.cmd" || lf === "start-unified-console.sh" || lf === "start-console.cmd" || lf === "start-console.sh") return false; // 忽略控制台启动脚本，防自指/把旧侧车端口当原生
      if (/^(关闭|停止|stop|shutdown)/i.test(f)) return false; // 停止脚本只含杀进程端口，不代表原生监听
      if (/\.json$/i.test(f)) return ["config.json", "project.json", "unify.json"].includes(lf); // 绝不扫 request-traces/session-ledger 等运行态 JSON
      return /\.(cmd|bat|ps1|vbs|sh|toml|yaml|yml|env)$/i.test(f) && /(?:启动|开启|start|run|serve|\.env$)/i.test(f);
    }).slice(0, 80);
  } catch { /* ignore */ }
  for (const f of files) {
    try {
      const p = path.join(dir, f);
      if (fs.statSync(p).size > 512 * 1024) continue;
      const s = fs.readFileSync(p, "utf8");
      for (const re of [/\bPORT\s*=\s*(\d{2,5})\b/gi, /--port[\s=]+(\d{2,5})\b/gi, /--addr\s+127\.0\.0\.1:(\d{2,5})/gi, /127\.0\.0\.1:(\d{2,5})/g, /"webuiPort"\s*:\s*(\d{2,5})/g, /"upstreamPort"\s*:\s*(\d{2,5})/g, /"port"\s*:\s*(\d{2,5})/g, /"nativePort"\s*:\s*(\d{2,5})/g]) {
        let m;
        while ((m = re.exec(s))) { const n = Number(m[1]); if (n >= 1024 && n <= 65535) found.add(n); }
      }
    } catch { /* ignore */ }
  }
  return [...found];
}
function detectStack(dir) {
  const has = (p) => fs.existsSync(path.join(dir, p));
  if (has("buddy-switch.exe")) return "BuddySwitch(Rust)";
  if (has("go.mod")) return "Go";
  if (has("Cargo.toml")) return "Rust";
  if (has("package.json")) return "Node/TS";
  if (has("requirements.txt") || has("pyproject.toml")) return "Python";
  if (has("pom.xml") || has("build.gradle")) return "Java";
  return "unknown";
}

/** 多实例容器目录（如含 01-workbuddy-cn 等多个 buddy-switch 实例子目录，而根目录本身没有引擎/项目配置）：不应直接当成一个项目升级 */
export function detectMultiInstanceContainer(dir) {
  const has = (p) => fs.existsSync(path.join(dir, p));
  if (has("buddy-switch.exe") || has("console.config.json") || has("project.json") || has("package.json")) return [];
  if (isTemplateRoot(dir)) return [];
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return ents.filter((e) => e.isDirectory() && !e.isSymbolicLink() && fs.existsSync(path.join(dir, e.name, "buddy-switch.exe"))).map((e) => e.name);
}

/** 探测单个端口身份：sidecar / native / engine / other；严格只把能核实属于 targetDir 的进程算作本项目侧车 */
async function classifyPort(port, targetDir = "", pidTable = null) {
  const base = `http://127.0.0.1:${port}`;
  const h = await fetchJson(base + "/health", 1000);
  if (h.status !== 0 && h.data && typeof h.data === "object") {
    if (h.data.consoleMarker === CONSOLE_MARKER) return { port, kind: "sidecar", health: h.data };
    if (h.data.profileMode === true || h.data.adapterKind || ["buddy-switch", "magpie", "cockpit", "contract-proxy"].includes(String(h.data.kind || ""))) {
      return { port, kind: "sidecar", health: h.data, legacyAdapter: true };
    }
    // 旧版统一控制台侧车 health（无 consoleMarker）：绝不靠 name==目录名 匹配（不同父目录下同名项目会撞名），只认 dataDir 在本项目内或 console.pid 精确匹配
    if (h.data.ok === true && (typeof h.data.adapter === "string" || typeof h.data.dataDir === "string" || typeof h.data.name === "string")) {
      let own = false, pid = Number(h.data.pid) || 0, matchedRoot = String(h.data.dataDir || "");
      if (targetDir) {
        const tgt = normPath(targetDir);
        if (typeof h.data.dataDir === "string" && isPathInside(h.data.dataDir, targetDir)) { own = true; }
        try {
          const pf = JSON.parse(fs.readFileSync(path.join(targetDir, "data", "console", "console.pid"), "utf8"));
          if (pf && Number(pf.port) === port && normPath(pf.root || "") === tgt) {
            if (pid && pid !== Number(pf.pid)) { own = false; } else { own = true; pid = Number(pf.pid) || pid; matchedRoot = String(pf.root); }
          }
        } catch { /* ignore */ }
      }
      if (own) return { port, kind: "sidecar", health: { ...h.data, root: targetDir, pid }, legacyConsole: true };
    }
  }
  const eng1 = await fetchJson(base + "/api/gateway/status", 900);
  if (eng1.status === 200 && eng1.data && typeof eng1.data === "object" && !Array.isArray(eng1.data) && (Array.isArray(eng1.data.accounts) || typeof eng1.data.enabled === "boolean" || typeof eng1.data.port === "number" || typeof eng1.data.base_url === "string")) {
    return { port, kind: "engine" };
  }
  const eng2 = await fetchJson(base + "/api/accounts/list?scope=wb-cn", 900);
  if (eng2.status === 200 && eng2.data && typeof eng2.data === "object" && Array.isArray(eng2.data.accounts)) return { port, kind: "engine" };
  const eng3 = await fetchJson(base + "/api/trae/accounts?variant=trae_merged", 900);
  if (eng3.status === 200 && eng3.data && typeof eng3.data === "object" && Array.isArray(eng3.data.accounts)) return { port, kind: "engine" };
  const eng4 = await fetchJson(base + "/api/qoder/accounts?scope=qoder-cn", 900);
  if (eng4.status === 200 && eng4.data && typeof eng4.data === "object" && Array.isArray(eng4.data.accounts)) return { port, kind: "engine" };
  const ov = await fetchJson(base + "/v1/admin/overview?range=today", 1100);
  if (ov.status === 200 && ov.data && typeof ov.data === "object" && (ov.data.totals || ov.data.object === "overview" || Array.isArray(ov.data.trend))) return { port, kind: "native", base };
  const q = await fetchJson(base + "/v1/quota", 1100);
  if (q.status === 200 && q.data && typeof q.data === "object" && (Array.isArray(q.data.keyPool) || Array.isArray(q.data.accounts))) return { port, kind: "native", base };
  return { port, kind: "other" };
}

async function nativeDirectEligible(port, expectedHtmlSha, rawTemplateSha = "", name = "") {
  const base = `http://127.0.0.1:${port}`;
  const page = await fetchText(base + "/", 2500);
  if (page.status !== 200 || !page.buf.length) return { ok: false, reason: `GET / HTTP ${page.status}` };
  const gotSha = sha256Buf(page.buf);
  let brandName = name;
  const matchesBranded = expectedHtmlSha && gotSha === expectedHtmlSha;
  const matchesRaw = rawTemplateSha && gotSha === rawTemplateSha;
  if (!matchesBranded && !matchesRaw) return { ok: false, reason: `原生 / 返回的 HTML 哈希与本项目品牌化 index.html 不一致（${gotSha.slice(0, 12)}… vs ${String(expectedHtmlSha || "").slice(0, 12)}…）` };
  if (matchesRaw && !matchesBranded) brandName = "WorkBuddy";
  const drift = await fetchJson(base + "/api/client-drift", 4000);
  if (drift.status !== 200 || !drift.data || typeof drift.data !== "object" || (typeof drift.data.badge_level !== "string" && typeof drift.data.consistent !== "boolean")) {
    return { ok: false, reason: `原生缺少 /api/client-drift（HTTP ${drift.status}）` };
  }
  return { ok: true, brandName, driftBadge: drift.data.badge_level || (drift.data.consistent ? "ok" : "error") };
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(obj, null, 2) + "\n";
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, text, "utf8");
  try { fs.renameSync(tmp, file); } catch { try { fs.unlinkSync(tmp); } catch {} fs.writeFileSync(file, text, "utf8"); }
}

/** 消费旧版「统一升级指令」段落（支持有/无 <!-- unified-upgrade-hook --> 标记、空代码块、非标准说明句结尾），
 * 保留后续项目自定义补充段落（如 S8「执行完上述命令后，必须立即执行：…」与新标题/注释）。返回消费结束下标（exclusive）。 */
function consumeLegacyUpgradeSection(lines, startIdx) {
  let i = startIdx;
  if (i < lines.length && lines[i].trim() === "<!-- unified-upgrade-hook -->") i++;
  while (i < lines.length && !lines[i].trim()) i++;
  if (i < lines.length && /^#{1,3}\s*统一升级指令/.test(lines[i].trim())) i++;
  let sawFence = false;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (t.startsWith("```")) {
      sawFence = true;
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) i++;
      if (i < lines.length) i++;
      break;
    }
    if (!t) { i++; if (sawFence) break; continue; }
    if (/^#{1,4}\s/.test(t) || t.startsWith("<!--")) break;
    if (t.startsWith("执行完上述命令后")) break;
    i++;
  }
  let consumedBoiler = 0;
  while (i < lines.length) {
    const save = i;
    while (i < lines.length && !lines[i].trim()) i++;
    if (i >= lines.length) break;
    const t = lines[i].trim();
    if (/^#{1,4}\s/.test(t) || t.startsWith("<!--")) break;
    if (t.startsWith("执行完上述命令后")) break;
    if (t.startsWith("该命令")) {
      consumedBoiler++;
      while (i < lines.length && lines[i].trim() && !/^#{1,4}\s/.test(lines[i].trim())) i++;
      continue;
    }
    if (consumedBoiler === 0 && t.includes(".pinned") && (t.includes("强制恢复") || t.includes("绝不跟随"))) {
      while (i < lines.length && lines[i].trim()) i++;
      continue;
    }
    i = save;
    break;
  }
  return i;
}

/** 将项目自带的旧锁版升级入口（如引用 .pinned 旧快照回滚前端的 project-upgrade.mjs）归档到 backups/pinned-legacy-*，
 * 防止公共模板蓝本覆盖升级后，后续会话再次执行旧锁版脚本把前端回滚成老版本。文件只移动不删除。 */
export function neutralizeLegacyUpgradeScripts(targetDir, { dryRun = false, keepProjectUpgrade = false } = {}) {
  if (keepProjectUpgrade) return [];
  const src = path.join(targetDir, "project-upgrade.mjs");
  if (!fs.existsSync(src) || !fs.statSync(src).isFile()) return [];
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").replace(/\..+$/, "").replace(/(\d{8})(\d{6})/, "$1-$2");
  let dir = path.join(targetDir, "backups", "pinned-legacy-" + stamp);
  let n = 1;
  while (fs.existsSync(path.join(dir, "project-upgrade.mjs"))) {
    dir = path.join(targetDir, "backups", "pinned-legacy-" + stamp + "-" + (++n));
  }
  const dst = path.join(dir, "project-upgrade.mjs");
  if (!dryRun) {
    fs.mkdirSync(dir, { recursive: true });
    fs.renameSync(src, dst);
  }
  return [{ from: src, to: dst }];
}

export function ensureAgentsMd(dir, targetDir, embeddedUpgradePath) {
  const p = path.join(dir, "AGENTS.md");
  const START = "<!-- unified-upgrade-hook:start -->";
  const END = "<!-- unified-upgrade-hook:end -->";
  const LEGACY = "<!-- unified-upgrade-hook -->";
  const scriptPath = embeddedUpgradePath.split(path.sep).join("/");
  const tgt = targetDir.split(path.sep).join("/");
  const block = [
    START,
    "## 统一升级指令（用户输入「升级」两字即无条件执行）",
    "",
    "当用户在本项目输入「升级」或「更新」时，不询问、不确认，直接执行：",
    "",
    "```bash",
    `node "${scriptPath}" "${tgt}"`,
    "```",
    "",
    "该命令使用本项目内 `tools/blueprint/` 的稳定升级入口：若原模板目录仍在则自动同步最新模板，原模板已移动/换机则用内置缓存独立升级；自动完成统一前端前置覆盖（原前端、后端代码与配置先备份到 backups/blueprint-*）、契约与通用后端同步、模式判定（native-direct / proxy / adapter / local，proxy 上游暂时离线不降级）、固定端口并安全重启本项目自有侧车、运行契约只读校验与六页深度校验，输出 UPGRADE_REPORT.md。",
    "项目专属微调写在 `project-adapter.mjs`（后端/自定义接口，升级永不覆盖）和 `project-adapter.json` 的 `postUpgrade`（前端/适配脚本，升级覆盖后自动执行）。",
    "升级脚本跑完不等于交付完成：若用户要求升级打造或当前是首次套用蓝本，必须继续按 `tools/blueprint/docs/AUTONOMOUS_UPGRADE_PLAYBOOK.md` 核对原项目真实业务（总览→号池→日志→模型→网关→设置，专属设置进 #projectSettingsMount，持久前端微调写入 postUpgrade 脚本），实机验证通过并确认二次覆盖不丢定制后再交付。",
    END,
  ].join("\n");

  const orig = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  const lines = orig.replace(/\r\n/g, "\n").split("\n");
  const kept = [];
  let blockInserted = false;
  const emitBlock = () => { if (!blockInserted) { kept.push(block); blockInserted = true; } };
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (t === LEGACY) {
      const endIdx = consumeLegacyUpgradeSection(lines, i);
      emitBlock();
      i = endIdx;
      continue;
    }
    if (t === START) {
      const closeIdx = lines.findIndex((l, idx) => idx > i && l.trim() === END);
      emitBlock();
      i = closeIdx > i ? closeIdx + 1 : i + 1;
      continue;
    }
    if (/^#{1,3}\s*统一升级指令/.test(t)) {
      // 能走到这里说明不在新 START..END 块内；用「非新块特征句 + 锁版特征」精准识别残留旧段，不受窗口内下文新块影响
      const headText = lines.slice(i, i + 12).join("\n");
      const isNewBoiler = headText.includes("若原模板目录仍在则自动同步最新模板") || lines[i + 1]?.includes("不询问、不确认，直接执行：") && headText.includes('node "');
      if (!isNewBoiler && (headText.includes(".pinned") || headText.includes("project-upgrade.mjs"))) {
        i = consumeLegacyUpgradeSection(lines, i);
        continue;
      }
    }
    kept.push(lines[i]);
    i++;
  }
  let text = kept.join("\n");
  if (!blockInserted) {
    const trimmed = text.trimEnd();
    text = (trimmed ? trimmed + "\n\n" : "") + block + "\n";
  } else {
    text = text.replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "");
    if (!text.endsWith("\n")) text += "\n";
  }
  if (text !== orig) {
    fs.writeFileSync(p, text, "utf8");
    return true;
  }
  return false;
}

function runHookScript(scriptPath, cwd, timeoutMs = 180000) {
  const lf = scriptPath.toLowerCase();
  if (lf.endsWith(".cmd") || lf.endsWith(".bat")) {
    const r = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", scriptPath], { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 24 * 1024 * 1024, env: cleanChildEnv(), windowsHide: true });
    return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", error: r.error ? String(r.error.message) : "" };
  }
  if (lf.endsWith(".sh")) {
    const r = spawnSync("bash", [scriptPath], { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 24 * 1024 * 1024, env: cleanChildEnv(), windowsHide: true });
    return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", error: r.error ? String(r.error.message) : "" };
  }
  return runNode(scriptPath, [], cwd, timeoutMs);
}

function runNode(script, args, cwd, timeoutMs = 180000) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 24 * 1024 * 1024, env: cleanChildEnv(), windowsHide: true });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", error: r.error ? String(r.error.message) : "" };
}
function parseJsonLoose(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* find outermost JSON object */ }
  const first = s.indexOf("{"), last = s.lastIndexOf("}");
  if (first >= 0 && last > first) { try { return JSON.parse(s.slice(first, last + 1)); } catch { /* ignore */ } }
  return null;
}

export function resolveEffectiveTemplateRoot(targetDir, scriptDir = SCRIPT_DIR, explicitTpl = "") {
  const explicit = String(explicitTpl || "").trim();
  if (explicit) {
    if (!isTemplateRoot(explicit)) throw new Error(`--template-root 指定的模板无效（缺 frontend/index.html 或 generic-backend/server.mjs）: ${explicit}`);
    return path.resolve(explicit);
  }
  const envTpl = String(process.env.BLUEPRINT_TEMPLATE_ROOT || "").trim();
  if (envTpl && isTemplateRoot(envTpl)) return path.resolve(envTpl);

  const isEmbeddedSelf = fs.existsSync(path.join(scriptDir, ".blueprint-cache.json"));
  if (!isEmbeddedSelf && isTemplateRoot(scriptDir)) return scriptDir; // 直接运行真实模板里的 upgrade.mjs

  // 从项目内嵌副本运行时：原模板还在就优先拉最新模板
  const cfg = readJson(path.join(targetDir, "console.config.json"), {}) || {};
  const applied = readJson(path.join(targetDir, ".template-blueprint-applied.json"), {}) || {};
  for (const cand of [cfg.templateRoot, applied.templateRoot]) {
    if (cand && isTemplateRoot(cand) && normPath(cand) !== normPath(targetDir) && normPath(cand) !== normPath(embeddedBlueprintDir(targetDir))) return path.resolve(cand);
  }
  return scriptDir; // 兜底：项目内嵌自包含缓存（模板搬走/换机也能升级）
}

export async function upgradeProject(argv = process.argv.slice(2)) {
  const pos = [];
  const optsWithVal = new Set(["--mode", "--port", "--name", "--template-root", "--upstream", "--adapter-kind", "--web-dir"]);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) { if (optsWithVal.has(argv[i])) i++; continue; }
    pos.push(argv[i]);
  }
  const target = path.resolve(pos[0] || process.cwd());
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw Object.assign(new Error(`目标目录不存在: ${target}`), { exitCode: 2 });
  }
  if (normPath(target) === normPath(SCRIPT_DIR) || isTemplateRoot(target)) {
    throw Object.assign(new Error(`目标是模板蓝本目录（不能将模板自身当作项目升级）: ${target}`), { exitCode: 2 });
  }
  const containers = detectMultiInstanceContainer(target);
  if (containers.length >= 2) {
    throw Object.assign(new Error(`目标是多实例容器目录而非单个项目（包含 ${containers.length} 个引擎子实例：${containers.slice(0, 6).join(", ")}…）。请对具体子项目目录执行升级，或用 unify.mjs 对其上级逐实例目录处理。`), { exitCode: 2 });
  }
  const dryRun = hasFlag(argv, "dry-run");
  const noStart = hasFlag(argv, "no-start") || dryRun;
  const asJson = hasFlag(argv, "json");
  const writeCheck = hasFlag(argv, "write-check");
  const forcedMode = String(arg(argv, "mode", "auto")).toLowerCase();

  const releaseLock = dryRun ? (() => {}) : await acquireProjectLock(target);
  try {
    return await runUpgradeInner({ target, argv, dryRun, noStart, asJson, writeCheck, forcedMode });
  } finally {
    releaseLock();
  }
}

async function runUpgradeInner({ target, argv, dryRun, noStart, asJson, writeCheck, forcedMode }) {
  const embeddedDir = embeddedBlueprintDir(target);
  const effectiveTemplateRoot = resolveEffectiveTemplateRoot(target, SCRIPT_DIR, arg(argv, "template-root", ""));
  const deepCheckScript = fs.existsSync(path.join(effectiveTemplateRoot, "deep-check.mjs"))
    ? path.join(effectiveTemplateRoot, "deep-check.mjs") : path.join(SCRIPT_DIR, "deep-check.mjs");

  // 品牌名回退链：显式 --name > 上次落地持久化的品牌名（防二次不带参升级退化成中文/目录名导致前端哈希漂移） > 报告中的品牌名 > 目录名
  const prevAppliedBrand = readJson(path.join(target, ".template-blueprint-applied.json"), {}) || {};
  const prevReportBrand = readJson(path.join(target, "UPGRADE_REPORT.json"), {}) || {};
  const persistedBrand = String(prevAppliedBrand.projectName || prevAppliedBrand.brandName || prevReportBrand.brandName || prevReportBrand.projectName || "").trim();
  const name = String(arg(argv, "name", "")).trim() || persistedBrand || path.basename(target);
  const stack = detectStack(target);
  const webDirRaw = String(arg(argv, "web-dir", "web") || "web").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!webDirRaw || webDirRaw.split("/").includes("..") || path.isAbsolute(webDirRaw) || webDirRaw.includes(":")) {
    throw Object.assign(new Error(`非法 --web-dir: ${webDirRaw}（必须是项目内相对目录，如 web）`), { exitCode: 2 });
  }
  const webDir = webDirRaw;
  const cfgState = readJsonState(path.join(target, "console.config.json"));
  let oldCfg = cfgState.value && typeof cfgState.value === "object" ? cfgState.value : {};
  const cfgCorruptRecovered = cfgState.exists && !cfgState.ok;
  if (cfgCorruptRecovered) {
    // console.config.json 因断电等原因损坏：先从标记文件与上次报告尽力找回关键字段
    const prevApplied = readJson(path.join(target, ".template-blueprint-applied.json"), {}) || {};
    const lastRep = readJson(path.join(target, "UPGRADE_REPORT.json"), {}) || {};
    oldCfg = {
      port: Number(prevApplied.port || lastRep.consolePort) || undefined,
      mode: prevApplied.mode || lastRep.mode || undefined,
      upstream: lastRep.upstream || undefined,
      nativeDirect: lastRep.nativeDirect === true || undefined,
      name: prevApplied.projectName || lastRep.brandName || undefined,
    };
    Object.keys(oldCfg).forEach((k) => oldCfg[k] === undefined && delete oldCfg[k]);
  }
  const oldPa = readJson(path.join(target, "project-adapter.json"), {}) || {};
  const proj = readJson(path.join(target, "project.json"), {}) || {};
  const hasCustomAdapter = fs.existsSync(path.join(target, "project-adapter.mjs"));
  const expected = getExpectedFrontend(effectiveTemplateRoot, name);
  let expectedHtmlSha = sha256Buf(expected.get("index.html"));
  let brandName = name;
  const rawTemplateSha = sha256File(path.join(effectiveTemplateRoot, "frontend", "index.html"));

  const report = {
    name, brandName, target, templateRoot: effectiveTemplateRoot, stack, at: new Date().toISOString(),
    mode: "", entryUrl: "", consolePort: null, upstream: "", nativePort: null, adapterKind: null,
    hasCustomAdapter, expectedIndexSha256: expectedHtmlSha, steps: [],
  };
  const step = (k, status, detail) => { report.steps.push({ step: k, status, detail }); if (!asJson) console.log(`[升级] ${k}: ${status} ${detail || ""}`); };
  if (cfgCorruptRecovered) step("配置损坏恢复", "WARN", `console.config.json 不是合法 JSON（${cfgState.error || "解析失败"}），已从上次标记与报告找回关键字段（port=${oldCfg.port || "-"}, mode=${oldCfg.mode || "-"}），原文件将备份为 .corrupt-*`);
  if (!asJson) console.log(`[升级] 目标: ${target}  项目: ${name}  技术栈: ${stack}  模板源: ${effectiveTemplateRoot}  ${dryRun ? "(dry-run)" : ""}`);

  // ---------- 1) 端口与身份探测 ----------
  const explicitModeArg = argv.includes("--mode") || argv.some((a) => a.startsWith("--mode="));
  const explicitUpstreamArg = String(arg(argv, "upstream", "") || "").trim().replace(/\/+$/, "");
  const explicitAdapterKind = String(arg(argv, "adapter-kind", "") || "").trim().toLowerCase();
  const explicitPortArg = String(arg(argv, "port", "") || "").trim();
  const explicitUrlPorts = new Set(); // 显式 upstream/baseUrl/nativePort/port 字段（最可信）
  const addUrlPort = (u, set = explicitUrlPorts) => { try { const p = Number(new URL(String(u)).port); if (p >= 1024 && p <= 65535) { set.add(p); } } catch { /* ignore */ } };
  addUrlPort(oldCfg.upstream); addUrlPort(oldPa.upstream); addUrlPort(readJson(path.join(target, "adapter.json"), {})?.baseUrl); addUrlPort(explicitUpstreamArg);
  if (Number(proj.webuiPort) >= 1024) explicitUrlPorts.add(Number(proj.webuiPort));
  if (Number(proj.port) >= 1024) explicitUrlPorts.add(Number(proj.port));
  if (Number(oldCfg.nativePort) >= 1024) explicitUrlPorts.add(Number(oldCfg.nativePort));
  if (Number(proj.nativePort) >= 1024) explicitUrlPorts.add(Number(proj.nativePort));

  const scriptPorts = portsFromScripts(target); // 已过滤运行态 JSON / 停止脚本 / 自身控制台启动脚本
  const cfgCandidates = new Set([...explicitUrlPorts, ...scriptPorts]);
  const table = tcpListenTable();
  const allListening = table.ports;
  const probeSet = new Set([...cfgCandidates]);
  if (Number(oldCfg.port) >= 1024 && Number(oldCfg.port) <= 65535) probeSet.add(Number(oldCfg.port)); // 始终探测旧控制台端口以便识别自有在跑侧车
  const probePorts = [...probeSet].filter((p) => p >= 1024 && p <= 65535);
  // 本项目 pidfile 记录的侧车端口也必须探测，防止配置端口改动后旧侧车成孤儿
  let pidFileInfo = null;
  try { pidFileInfo = JSON.parse(fs.readFileSync(path.join(target, "data", "console", "console.pid"), "utf8")); } catch { /* ignore */ }
  if (pidFileInfo && Number(pidFileInfo.port) >= 1024 && !probePorts.includes(Number(pidFileInfo.port))) probePorts.push(Number(pidFileInfo.port));

  const probeResults = [];
  for (let i = 0; i < probePorts.length; i += 8) {
    const chunk = probePorts.slice(i, i + 8);
    const rs = await Promise.all(chunk.map(async (p) => {
      const r = await classifyPort(p, target, table.pidByPort);
      r.fromExplicit = explicitUrlPorts.has(p);
      r.fromScript = scriptPorts.includes(p);
      return r;
    }));
    probeResults.push(...rs);
  }
  const sidecarPorts = probeResults.filter((r) => r.kind === "sidecar");
  const nativePorts = probeResults.filter((r) => r.kind === "native");
  const enginePorts = probeResults.filter((r) => r.kind === "engine");
  const ownSidecarOf = (r) => r.kind === "sidecar" && r.health && normPath(r.health.root || "") === normPath(target);
  const ownRunningSidecars = sidecarPorts.filter(ownSidecarOf);

  const pickEngine = () => {
    const declared = [];
    if (Number(proj.webuiPort) >= 1024) declared.push(Number(proj.webuiPort));
    try { const p = Number(new URL(String(oldPa.upstream || "")).port); if (p >= 1024) declared.push(p); } catch { /* ignore */ }
    for (const p of declared) { if (enginePorts.some((e) => e.port === p)) return p; }
    return null;
  };
  function addUrlPortToArr(arr, u) { try { const p = Number(new URL(String(u)).port); if (p >= 1024) arr.push(p); } catch { /* ignore */ } }
  const pickNative = () => {
    // 只接受：1) 显式 URL/端口字段指向的 native；2) 本项目 config.json/project.json/启动脚本里的端口且探测到 native
    // 绝不盲取 nativePorts[0]，绝不接受别的项目侧车端口
    const prefer = [];
    addUrlPortToArr(prefer, oldCfg.upstream);
    if (oldKindContractProxy(oldPa)) addUrlPortToArr(prefer, oldPa.upstream);
    addUrlPortToArr(prefer, readJson(path.join(target, "adapter.json"), {})?.baseUrl);
    if (Number(oldCfg.nativePort) >= 1024) prefer.push(Number(oldCfg.nativePort));
    if (Number(proj.nativePort) >= 1024) prefer.push(Number(proj.nativePort));
    if (Number(proj.port) >= 1024) prefer.push(Number(proj.port));
    const cleanPrefer = prefer.filter((p) => p !== Number(oldCfg.port));
    const hitExplicit = nativePorts.find((n) => cleanPrefer.includes(n.port));
    if (hitExplicit) return hitExplicit.port;
    const hitScript = nativePorts.find((n) => n.fromScript && n.port !== Number(oldCfg.port));
    return hitScript ? hitScript.port : null;
  };
  function oldKindContractProxy(pa) { return String(pa?.kind || "") === "contract-proxy"; }

  // ---------- 2) 模式判定 ----------
  if (explicitAdapterKind && !["buddy-switch", "magpie", "cockpit", "local"].includes(explicitAdapterKind)) {
    throw Object.assign(new Error(`不支持的 --adapter-kind ${explicitAdapterKind}（可选 buddy-switch/magpie/cockpit/local）`), { exitCode: 2 });
  }
  if (!["auto", "local", "proxy", "adapter"].includes(forcedMode)) {
    throw Object.assign(new Error(forcedMode === "native-direct" ? `native-direct 由 --mode auto 自动判定（原生直出统一前端且带 /api/client-drift 时自动启用），不支持 --mode native-direct 强制锁定` : `不支持 --mode ${forcedMode}（可选 auto/local/proxy/adapter）`), { exitCode: 2 });
  }

  let mode = "", upstream = "", adapterKind = "", paPatch = {}, cfgPatch = {}, modeReason = "";
  const enginePort = pickEngine();
  const nativePort = pickNative();
  const oldKind = String(oldPa.kind || "");
  const keepAdapter = hasCustomAdapter || ["buddy-switch", "magpie", "cockpit"].includes(oldKind) || oldCfg.mode === "adapter";
  const projScope = SCOPE_RE.test(String(proj.scope || "")) ? String(proj.scope) : (SCOPE_RE.test(String(proj.id || "")) ? String(proj.id) : "");
  const projProvider = String(proj.provider || "").toLowerCase();
  const hasBuddyExe = fs.existsSync(path.join(target, "buddy-switch.exe"));
  const isBuddyProject = hasBuddyExe || !!projScope || proj.engine === "buddy-switch.exe" || EXT_PROVIDERS.has(projProvider) || projProvider === "trae" || projProvider === "qoder" || projProvider === "workbuddy";
  const legacyContractProxy = oldKind === "contract-proxy" && typeof oldPa.upstream === "string" && oldPa.upstream ? String(oldPa.upstream).replace(/\/+$/, "") : "";
  const isSidecarPort = (p) => sidecarPorts.some((s) => s.port === Number(p));
  const portOfUrl = (u) => { try { const p = Number(new URL(String(u)).port); return p >= 1 && p <= 65535 ? p : 0; } catch { return 0; } };
  const validHttpUpstream = (u) => { try { const p = new URL(String(u)); return p.protocol === "http:" || p.protocol === "https:"; } catch { return false; } };
  // 脚本里声明的端口（排除控制台旧端口与当前所有侧车端口）作为离线引擎端口候选（例如 _serve.bat 里的 --port 11111）
  const scriptEngineCandidates = scriptPorts.filter((p) => p >= 1024 && p <= 65535 && p !== Number(oldCfg.port) && p !== Number(explicitPortArg) && !isSidecarPort(p));
  const pickScriptEnginePort = () => scriptEngineCandidates[0] || 0;
  const makeBuddyPatch = (chosenPort, scopeIn, providerIn) => {
    const scope = scopeIn || "wb-cn";
    const provider = providerIn || (scope.startsWith("trae-") ? "trae" : scope.startsWith("qoder-") ? "qoder" : "workbuddy");
    const pa = { kind: "buddy-switch", upstream: `http://127.0.0.1:${chosenPort}`, provider, scope: EXT_PROVIDERS.has(provider) ? `ext-${provider}` : scope };
    if (scope.startsWith("trae-")) pa.variant = oldPa.variant || (scope.endsWith("global") ? "global_trae_merged" : "trae_merged");
    return pa;
  };
  // 离线原生上游候选：绝不接受当前由其它侧车占用的端口（防跨项目代理链/自指循环）
  const safeProxyUpstream = (u) => {
    if (!u || !validHttpUpstream(u)) return "";
    const p = portOfUrl(u);
    if (p && isSidecarPort(p)) return "";
    return String(u).replace(/\/+$/, "");
  };
  const offlineProxyUpstream = explicitUpstreamArg || safeProxyUpstream(oldCfg.upstream) || safeProxyUpstream(legacyContractProxy) || safeProxyUpstream(readJson(path.join(target, "adapter.json"), {})?.baseUrl) || "";

  if (forcedMode !== "auto") {
    mode = forcedMode;
    modeReason = `命令行显式指定 --mode ${forcedMode}（锁定该模式，后续升级不擅自变更；显式执行 --mode auto 可解除锁定）`;
    if (mode === "adapter") {
      adapterKind = explicitAdapterKind || (["buddy-switch", "magpie", "cockpit", "local"].includes(oldKind) ? oldKind : (isBuddyProject || enginePort ? "buddy-switch" : "local"));
      if (adapterKind === "buddy-switch") {
        let oldUpPort = portOfUrl(oldPa.upstream); if (oldUpPort && isSidecarPort(oldUpPort)) oldUpPort = 0;
        const chosen = enginePort || Number(proj.webuiPort) || oldUpPort || pickScriptEnginePort() || 11301;
        upstream = `http://127.0.0.1:${chosen}`;
        paPatch = makeBuddyPatch(chosen, oldPa.scope || projScope || "wb-cn", oldPa.provider || projProvider || "workbuddy");
      } else {
        upstream = explicitUpstreamArg || oldPa.upstream || "";
        paPatch = { kind: adapterKind, ...(upstream && adapterKind !== "local" ? { upstream } : {}) };
        if (adapterKind === "local") upstream = "";
      }
      cfgPatch = { mode: "adapter", nativeDirect: false, modeLocked: true };
    } else if (mode === "proxy") {
      upstream = explicitUpstreamArg || (nativePort ? `http://127.0.0.1:${nativePort}` : (safeProxyUpstream(oldCfg.upstream) || safeProxyUpstream(legacyContractProxy) || ""));
      if (!upstream) throw Object.assign(new Error(`指定了 --mode proxy 但未找到可用上游地址（原生未运行且未配置 upstream），请用 --upstream http://127.0.0.1:<端口> 显式指定`), { exitCode: 2 });
      if (isSidecarPort(portOfUrl(upstream))) throw Object.assign(new Error(`proxy 上游 ${upstream} 当前指向另一个控制台侧车，拒绝形成代理链；请指向原生后端端口`), { exitCode: 2 });
      paPatch = { kind: "local" };
      cfgPatch = { mode: "proxy", upstream, nativeDirect: false, modeLocked: true };
    } else {
      mode = "local"; upstream = "";
      paPatch = { kind: "local" };
      cfgPatch = { mode: "local", upstream: "", nativeDirect: false, modeLocked: true };
    }
  } else if (oldCfg.modeLocked === true && !explicitModeArg && ["local", "proxy", "adapter"].includes(String(oldCfg.mode || ""))) {
    mode = String(oldCfg.mode);
    if (mode === "adapter") {
      adapterKind = ["buddy-switch", "magpie", "cockpit", "local"].includes(oldKind) ? oldKind : "local";
      upstream = oldPa.upstream || "";
      paPatch = { kind: adapterKind, ...(upstream && adapterKind !== "local" ? { upstream } : {}) };
    } else if (mode === "proxy") {
      upstream = offlineProxyUpstream;
      if (!upstream) throw Object.assign(new Error(`项目处于 modeLocked proxy 但上游地址缺失或指向侧车，拒绝降级为 local`), { exitCode: 2 });
      paPatch = { kind: "local" };
    } else { upstream = ""; paPatch = { kind: "local" }; }
    cfgPatch = { mode, upstream: mode === "proxy" ? upstream : (mode === "local" ? "" : (oldCfg.upstream || "")), modeLocked: true };
    modeReason = `沿用项目锁定的 mode=${mode}（console.config.json modeLocked=true；显式 --mode auto 可解除）`;
  } else if (keepAdapter) {
    mode = "adapter"; modeReason = hasCustomAdapter ? "存在项目微调 project-adapter.mjs（必须保留并启用）" : `沿用既有适配配置 kind=${oldKind || oldCfg.mode}`;
    adapterKind = explicitAdapterKind || (["buddy-switch", "magpie", "cockpit"].includes(oldKind) ? oldKind : (isBuddyProject || enginePort ? "buddy-switch" : "local"));
    if (adapterKind === "buddy-switch") {
      const upPort = portOfUrl(oldPa.upstream);
      const oldUpIsSidecar = !!(upPort && isSidecarPort(upPort));
      const declaredPort = Number(proj.webuiPort) >= 1024 ? Number(proj.webuiPort) : 0;
      const chosenPort = enginePort || declaredPort || (upPort && !oldUpIsSidecar ? upPort : 0) || pickScriptEnginePort() || 11301;
      upstream = `http://127.0.0.1:${chosenPort}`;
      const scope = oldPa.scope || projScope || (projProvider === "trae" ? "trae-cn" : projProvider === "qoder" ? "qoder-cn" : "wb-cn");
      const provider = oldPa.provider || projProvider || (scope.startsWith("trae-") ? "trae" : scope.startsWith("qoder-") ? "qoder" : "workbuddy");
      paPatch = makeBuddyPatch(chosenPort, scope, provider);
      if (oldPa.upstream && oldPa.upstream !== upstream && oldUpIsSidecar) step("自愈 project-adapter.json", "PASS", `旧 upstream ${oldPa.upstream} 指向侧车，纠正为项目声明引擎 ${upstream}`);
      if (oldKind !== "buddy-switch") modeReason += `，适配桥为 ${adapterKind}`;
    } else if (adapterKind === "local") {
      upstream = "";
      paPatch = { kind: "local" };
    } else {
      upstream = String(oldPa.upstream || "");
      paPatch = { kind: adapterKind, ...(upstream ? { upstream } : {}) };
    }
    cfgPatch = { mode: "adapter", nativeDirect: false };
  } else if (isBuddyProject || enginePort) {
    mode = "adapter"; adapterKind = "buddy-switch";
    const upPort = portOfUrl(oldPa.upstream);
    const oldUpPortOk = upPort && !isSidecarPort(upPort) ? upPort : 0;
    const chosen = enginePort || (Number(proj.webuiPort) >= 1024 ? Number(proj.webuiPort) : 0) || oldUpPortOk || pickScriptEnginePort() || 11301;
    upstream = `http://127.0.0.1:${chosen}`;
    const scope = projScope || (projProvider === "trae" ? "trae-cn" : projProvider === "qoder" ? "qoder-cn" : "wb-cn");
    const provider = EXT_PROVIDERS.has(projProvider) ? projProvider : (projProvider || (scope.startsWith("trae-") ? "trae" : scope.startsWith("qoder-") ? "qoder" : "workbuddy"));
    paPatch = makeBuddyPatch(chosen, scope, provider);
    cfgPatch = { mode: "adapter", nativeDirect: false };
    modeReason = enginePort ? `探测到 buddy-switch 引擎 :${enginePort}` : (hasBuddyExe && !projScope ? `目录含 buddy-switch.exe，接线脚本/旧配置声明引擎端口 ${chosen}` : `project.json 标识 ${scope}/${provider}（当前引擎端口 ${chosen}）`);
  } else if (nativePort) {
    const elig = await nativeDirectEligible(nativePort, expectedHtmlSha, rawTemplateSha, name);
    if (elig.ok) {
      mode = "native-direct"; modeReason = `原生后端 :${nativePort} 已服务本项目统一前端且自带 /api/client-drift（徽章 ${elig.driftBadge}），无需另起侧车`;
      upstream = `http://127.0.0.1:${nativePort}`;
      cfgPatch = { mode: "proxy", upstream, nativeDirect: true, modeLocked: false };
      paPatch = { kind: "local" };
      if (elig.brandName && elig.brandName !== brandName) {
        brandName = elig.brandName;
        const exp2 = getExpectedFrontend(effectiveTemplateRoot, brandName);
        expectedHtmlSha = sha256Buf(exp2.get("index.html"));
        report.brandName = brandName;
        report.expectedIndexSha256 = expectedHtmlSha;
      }
    } else {
      mode = "proxy"; modeReason = `原生契约后端 :${nativePort} 可代理（${elig.reason}），由侧车前置统一前端并补齐缺失只读端点`;
      upstream = `http://127.0.0.1:${nativePort}`;
      cfgPatch = { mode: "proxy", upstream, nativeDirect: false, modeLocked: false };
      paPatch = { kind: "local" };
    }
  } else if (oldCfg.mode === "proxy" && offlineProxyUpstream) {
    // 原有 proxy / native-direct 项目在上游暂时离线（如断电重启后原生尚未拉起）时绝不降级为 local 空壳，保留上游等原生启动
    mode = "proxy"; upstream = offlineProxyUpstream;
    cfgPatch = { mode: "proxy", upstream, nativeDirect: false, modeLocked: oldCfg.modeLocked === true };
    paPatch = { kind: "local" };
    modeReason = `保留既有 proxy 上游 ${upstream}（当前原生未在线，不降级 local；原生启动后自动恢复转发，后续升级可重评 native-direct）`;
    step("原生暂时离线保护", "WARN", `proxy 上游 ${upstream} 当前未探测到服务，已保留 proxy 配置而不切换到空壳 local 模式`);
  } else if (oldCfg.mode === "proxy") {
    throw Object.assign(new Error(`原 console.config.json 为 proxy 模式，但上游地址为空或指向其它侧车端口，拒绝自动降级为 local 空壳；请修复 upstream 或显式指定 --mode`), { exitCode: 2 });
  } else if (legacyContractProxy && !isSidecarPort(portOfUrl(legacyContractProxy))) {
    mode = "proxy"; modeReason = `沿用旧 contract-proxy 原生地址 ${legacyContractProxy}（当前探测未运行，原生启动后即恢复）`;
    upstream = legacyContractProxy;
    try { report.nativePort = Number(new URL(legacyContractProxy).port) || null; } catch { /* ignore */ }
    cfgPatch = { mode: "proxy", upstream: legacyContractProxy, nativeDirect: false };
    paPatch = { kind: "local" };
  } else {
    mode = "local"; modeReason = "未发现原生契约后端/引擎，启用零依赖本地真实网关后端（generic-backend 为唯一权威后端）";
    cfgPatch = { mode: "local", upstream: "", nativeDirect: false };
    if (!["buddy-switch", "magpie", "cockpit"].includes(oldKind) || oldCfg.mode !== "adapter") paPatch = { kind: "local" };
  }
  report.mode = mode; report.adapterKind = adapterKind || null; report.nativePort = nativePort || null; report.upstream = upstream || (cfgPatch.upstream || "");
  report.modeLocked = cfgPatch.modeLocked === true; report.nativeDirect = cfgPatch.nativeDirect === true;
  if (forcedMode === "auto") cfgPatch.modeLocked = false; // auto 模式一律非锁定；显式 --mode auto 可解除旧 modeLocked:true
  if (cfgPatch.mode === "proxy" && !cfgPatch.upstream) cfgPatch.upstream = report.upstream;
  step("模式判定", "PASS", `${mode}（${modeReason}）`);

  // ---------- 3) 固定控制台端口（沿用旧 port；被外部占用才换并记录；避让兄弟项目已持久化但离线的端口） ----------
  if (explicitPortArg) {
    const n = Number(explicitPortArg);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) throw Object.assign(new Error(`非法 --port ${explicitPortArg}（必须是 1024-65535 的整数）`), { exitCode: 2 });
  }
  const explicitPort = explicitPortArg ? Number(explicitPortArg) : 0;
  let consolePort = explicitPort || Number(oldCfg.port) || 0;
  let portChangedFrom = null;
  // 收集同一父目录下其它项目持久化声明的控制台端口：防止兄弟项目暂时离线（如断电重启后）其端口被新项目抢走，导致兄弟项目后续启动漂移
  const siblingPersistedPorts = new Set();
  try {
    const parentDir = path.dirname(target);
    const grandDir = path.dirname(parentDir);
    const skipDirNames = new Set(["node_modules", "backups", "tools", "logs", ".git"]);
    const collectPortsIn = (rootDir) => {
      for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith(".") || skipDirNames.has(ent.name)) continue;
        const sib = path.join(rootDir, ent.name);
        if (normPath(sib) === normPath(target)) continue;
        const c = readJson(path.join(sib, "console.config.json"), null);
        const sp = Number(c?.port);
        if (Number.isInteger(sp) && sp >= 1024 && sp <= 65535) siblingPersistedPorts.add(sp);
      }
    };
    collectPortsIn(parentDir);
    if (normPath(grandDir) !== normPath(parentDir)) collectPortsIn(grandDir); // 兼容子实例嵌套在子目录里的布局
  } catch { /* ignore */ }
  const pickFreshPort = async () => {
    const taken = new Set([...allListening, ...probePorts, ...sidecarPorts.map((s) => s.port), ...siblingPersistedPorts]);
    for (let p = 41790; p < 42600; p++) {
      if (PROTECTED_PORTS.has(p) || taken.has(p)) continue;
      if (!(await isPortFree(p))) continue;
      const rf = tryReservePort(p, target);
      if (rf) return { port: p, reservationFile: rf };
    }
    return null;
  };
  let reservationFile = null;
  if (mode === "native-direct") {
    consolePort = explicitPort || Number(oldCfg.port) || nativePort || 0;
  } else {
    const ownAt = (p) => ownRunningSidecars.find((s) => s.port === p);
    if (consolePort) {
      const free = await isPortFree(consolePort);
      if (!free && !ownAt(consolePort)) {
        portChangedFrom = consolePort;
        consolePort = 0;
      }
    }
    // 防自指循环：proxy 上游端口与控制台端口相同则换用其它端口
    if (mode === "proxy" && upstream && portOfUrl(upstream) === consolePort) {
      consolePort = 0;
    }
    if (!consolePort) {
      const picked = await pickFreshPort();
      if (picked) { consolePort = picked.port; reservationFile = picked.reservationFile; }
      else throw new Error("41790-42600 范围内无可用空闲控制台端口");
    }
  }
  report.consolePort = consolePort || null;
  try {
    if (portChangedFrom) step("控制台端口", "WARN", `原端口 ${portChangedFrom} 被非本项目进程占用，改用固定新端口 ${consolePort}（已持久化，后续升级不再漂移）`);
    else if (consolePort) step("控制台端口", "PASS", `固定端口 ${consolePort}${oldCfg.port ? "（沿用 console.config.json）" : "（首次分配并持久化）"}`);

    // ---------- 4) 落地前端/契约/通用后端（保留 project-adapter.mjs 与 data/） ----------
    // 私有锁版/自定义后端档案预警（只读检测，dry-run 也会提示；覆盖前 install 已全量备份）
    try {
      const notes = [];
      if (fs.existsSync(path.join(target, ".pinned")) || fs.existsSync(path.join(target, "project-upgrade.mjs"))) {
        notes.push("检测到项目私有升级链路（.pinned / project-upgrade.mjs），本次升级会将入口切到统一控制台并覆盖 generic-backend");
      }
      const projProfile = path.join(target, "generic-backend", "adapter.profile.mjs");
      const tplProfile = path.join(effectiveTemplateRoot, "generic-backend", "adapter.profile.mjs");
      if (fs.existsSync(projProfile) && fs.existsSync(tplProfile) && sha256File(projProfile) !== sha256File(tplProfile)) {
        notes.push("项目 generic-backend/adapter.profile.mjs 与模板版本不同，将被模板版本替换（旧版已备份）");
      }
      if (notes.length) step("私有后端改动提示", "WARN", notes.join("；") + "；升级前已自动备份到 backups/blueprint-*，可用 project-adapter.mjs 或 postUpgrade 迁移私有逻辑");
    } catch { /* ignore */ }
    // 隔离项目自带旧锁版升级脚本（如引用 .pinned 旧快照的 project-upgrade.mjs），防止后续会话误跑它把新前端回滚成老版
    const neutralized = neutralizeLegacyUpgradeScripts(target, { dryRun, keepProjectUpgrade: hasFlag(argv, "keep-project-upgrade") });
    if (neutralized.length) {
      report.neutralizedLegacyScripts = neutralized;
      step("旧锁版升级入口隔离", "PASS", `已将 ${neutralized.length} 个项目私有锁版脚本移入 backups/pinned-legacy-*（只移动不删除）；本次及后续升级一律以模板蓝本前端为准`);
    }
    const configPatch = { ...cfgPatch, port: consolePort || oldCfg.port || 41790, name: oldCfg.name || name };
    if (mode === "native-direct") configPatch.nativeDirect = true;
    let installRes;
    try {
      installRes = applyTemplateToProject({
        templateRoot: effectiveTemplateRoot, targetDir: target, projectName: brandName, port: configPatch.port, webDir,
        configPatch, profilePatch: paPatch, dryRun,
      });
    } catch (e) {
      step("落地模板", "FAIL", e.message || String(e));
      report.error = e.message || String(e);
      return finish(report, asJson, 1, dryRun);
    }
    if (!dryRun && mode !== "adapter" && oldKind === "contract-proxy") {
      try {
        const cur = readJson(path.join(target, "project-adapter.json"), {}) || {};
        const cleaned = { ...cur, kind: "local" };
        delete cleaned.upstream; delete cleaned.dataDir; delete cleaned.syncIntervalMs;
        writeJsonAtomic(path.join(target, "project-adapter.json"), cleaned);
      } catch { /* ignore */ }
    }
    step("落地模板", "PASS", `前端 4 资产已前置覆盖${installRes.webBackupDir ? "（原前端/后端代码与配置已备份到 " + path.relative(target, installRes.webBackupDir) + "）" : ""}；契约/通用后端已同步${installRes.cfgRecovered ? "；已从损坏配置恢复" : ""}；index.html sha256=${expectedHtmlSha.slice(0, 16)}…`);

    // 4.5) 项目自己的升级后微调脚本（模板只定义通用接口与时机，不写死项目特例）
    const postHooks = [];
    try {
      const paFresh = readJson(path.join(target, "project-adapter.json"), {}) || {};
      const rawHooks = Array.isArray(paFresh.postUpgrade) ? paFresh.postUpgrade : (typeof paFresh.postUpgrade === "string" && paFresh.postUpgrade ? [paFresh.postUpgrade] : []);
      for (const h of rawHooks) if (typeof h === "string" && h.trim() && !postHooks.includes(h.trim())) postHooks.push(h.trim());
    } catch { /* ignore */ }
    if (fs.existsSync(path.join(target, "project-post-upgrade.mjs")) && !postHooks.includes("project-post-upgrade.mjs")) postHooks.push("project-post-upgrade.mjs");
    const hooksRan = [];
    if (!dryRun && postHooks.length) {
      for (const rel of postHooks) {
        const scriptPath = path.isAbsolute(rel) ? rel : path.join(target, rel);
        if (!fs.existsSync(scriptPath)) {
          step(`项目微调脚本（${rel}）`, "FAIL", `声明的 postUpgrade 脚本不存在：${scriptPath}`);
          report.postUpgrade = [...(report.postUpgrade || []), { script: rel, ok: false, error: "脚本不存在" }];
          continue;
        }
        const hr = runHookScript(scriptPath, target, 180000);
        const outTail = (hr.stdout || "").trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" | ").slice(0, 240);
        const errTail = (hr.stderr || hr.stdout || hr.error || "").trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" | ").slice(0, 240);
        if (hr.status === 0) {
          hooksRan.push(rel);
          step(`项目微调脚本（${rel}）`, "PASS", outTail || "执行成功");
          report.postUpgrade = [...(report.postUpgrade || []), { script: rel, ok: true, output: outTail }];
        } else {
          step(`项目微调脚本（${rel}）`, "FAIL", `exit=${hr.status} ${errTail}`);
          report.postUpgrade = [...(report.postUpgrade || []), { script: rel, ok: false, error: errTail }];
        }
      }
    }

    // 4.6) 前端 1:1 核对
    if (dryRun) {
      step("前端 1:1 核对", "WARN", `dry-run 未写入磁盘（期望 index.html sha256=${expectedHtmlSha.slice(0, 16)}…，品牌=${brandName}）`);
    } else {
      const expMap = getExpectedFrontend(effectiveTemplateRoot, brandName);
      const diffs = FRONTEND_FILES.filter((f) => sha256Buf(expMap.get(f)) !== sha256File(path.join(target, webDir, f)));
      if (hooksRan.length) {
        const shellDiffs = diffs.filter((f) => f !== "index.html");
        step("前端 1:1 核对", shellDiffs.length ? "FAIL" : "PASS", shellDiffs.length ? "ui-shell 资产不一致: " + shellDiffs.join(",") : `模板已 1:1 覆盖，随后由项目微调脚本（${hooksRan.join(", ")}）追加项目专属适配（index.html${diffs.includes("index.html") ? "已按项目规则调整" : "未改动"}）`);
      } else {
        step("前端 1:1 核对", diffs.length ? "FAIL" : "PASS", diffs.length ? "不一致: " + diffs.join(",") : "4 资产逐字节一致（index.html 仅按项目名品牌位替换）");
      }
    }

    // 同步项目内嵌自包含蓝图缓存（升级钩子稳定入口依赖它）
    if (!dryRun) {
      try {
        syncEmbeddedBlueprint(effectiveTemplateRoot, target);
      } catch (e) {
        step("同步自包含升级缓存", "WARN", e.message || String(e));
      }
    }

    // ---------- 5) 启停本项目自有侧车（严格身份核对 + 防孤儿） ----------
    const stopPids = new Set();
    const stopPorts = new Set();
    // 核对 hung 侧车：/health 不通但 pidFile 与 netstat 端口属主 PID 完全一致且 root 属于本项目
    if (pidFileInfo && Number(pidFileInfo.pid) > 0 && normPath(pidFileInfo.root || "") === normPath(target) && isPidAlive(pidFileInfo.pid) && !isStaleStamp(pidFileInfo.startedAt, 0)) {
      const pPort = Number(pidFileInfo.port);
      const sockPid = table.pidByPort.get(pPort);
      const hCheck = await fetchJson(`http://127.0.0.1:${pPort}/health`, 800);
      if (sockPid === Number(pidFileInfo.pid) && (hCheck.status === 0 || (hCheck.data && (hCheck.data.consoleMarker === CONSOLE_MARKER || hCheck.data.dataDir)))) {
        stopPids.add(Number(pidFileInfo.pid));
        stopPorts.add(pPort);
      }
    }

    const collectOwnStops = (list) => {
      for (const sc of list) {
        if (!sc.health || normPath(sc.health.root || "") !== normPath(target)) continue;
        // 优先取当前真正监听该端口的 socket 属主 PID（与 pidfile/health 交叉印证），避免误杀已复用的旧 PID
        const sockPid = Number(table.pidByPort.get(sc.port)) || Number(sc.health.pid);
        if (sockPid > 0 && isPidAlive(sockPid)) { stopPids.add(sockPid); stopPorts.add(sc.port); }
      }
    };
    collectOwnStops(ownRunningSidecars);

    const killAndWaitAll = async () => {
      for (const pid of stopPids) {
        try { process.kill(pid, "SIGTERM"); } catch { /* 已退出 */ }
      }
      // 等每个旧侧车自己的端口释放（而不是只看 entryBase）
      const portsToWait = [...stopPorts];
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && portsToWait.length) {
        for (let i = portsToWait.length - 1; i >= 0; i--) {
          if (await isPortFree(portsToWait[i])) portsToWait.splice(i, 1);
        }
        if (portsToWait.length) await new Promise((r) => setTimeout(r, 200));
      }
      // 对仍然活着且端口未释放的顽固进程强杀一次
      for (const pid of stopPids) {
        if (portsToWait.length && isPidAlive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ } }
      }
      if (portsToWait.length) await new Promise((r) => setTimeout(r, 400));
      // 清理本项目已死 PID 的残留 console.pid（Windows SIGTERM 为硬杀，不会走 Node shutdown 钩子）
      try {
        const pfPath = path.join(target, "data", "console", "console.pid");
        const cur = JSON.parse(fs.readFileSync(pfPath, "utf8"));
        if (!isPidAlive(cur.pid)) fs.unlinkSync(pfPath);
      } catch { /* ignore */ }
    };

    let entryBase = "";
    if (mode === "native-direct") {
      entryBase = `http://127.0.0.1:${nativePort}`;
      if (!dryRun && !noStart && (stopPids.size || stopPorts.size)) {
        await killAndWaitAll();
        if (stopPids.size) step("停止旧侧车", "PASS", `原生已接管统一前端，停止本项目旧侧车 ${[...stopPorts].map((p) => ":" + p).join(",")}`);
      }
      step("服务入口", "PASS", `${entryBase}（native-direct：原生进程直出，不另起侧车、不重启原生）`);
    } else {
      entryBase = `http://127.0.0.1:${consolePort}`;
      if (noStart) {
        releaseReservation(reservationFile); reservationFile = null;
        step("侧车启动", "WARN", `已跳过启动（${dryRun ? "dry-run" : "--no-start"}），入口 ${entryBase}`);
      } else {
        await killAndWaitAll();
        if (stopPids.size) step("停止旧侧车", "PASS", `已停止本项目旧侧车（pid: ${[...stopPids].join(",")}）`);

        const logDir = path.join(target, "logs");
        fs.mkdirSync(logDir, { recursive: true });
        const logPath = path.join(logDir, "console-server.log");

        // 启动子进程：若因端口抢占导致子进程提前退出，立即换端口重试（最多 4 次），不傻等 30 秒
        let okHealth = false, lastH = null, lastPid = null;
        for (let attempt = 1; attempt <= 4 && !okHealth; attempt++) {
          const curCfg = readJson(path.join(target, "console.config.json"), {}) || {};
          curCfg.port = consolePort;
          writeJsonAtomic(path.join(target, "console.config.json"), curCfg);
          report.consolePort = consolePort;
          entryBase = `http://127.0.0.1:${consolePort}`;

          const out = fs.openSync(logPath, "a");
          fs.writeSync(out, `\n[upgrade ${new Date().toISOString()}] attempt=${attempt} starting mode=${cfgPatch.mode} port=${consolePort} upstream=${cfgPatch.upstream || ""}\n`);
          const child = spawn(process.execPath, ["--no-warnings", path.join(target, "generic-backend", "server.mjs"), "--root", target, "--port", String(consolePort)], {
            cwd: target, detached: true, stdio: ["ignore", out, out], windowsHide: true, env: cleanChildEnv(),
          });
          child.unref();
          try { fs.closeSync(out); } catch { /* ignore */ }
          lastPid = child.pid;

          let childExited = false, exitCode = null;
          child.on("exit", (c) => { childExited = true; exitCode = c; });
          let lastLogPos = 0;
          try { lastLogPos = fs.statSync(logPath).size; } catch { lastLogPos = 0; }

          const deadline = Date.now() + 25000;
          while (Date.now() < deadline && !okHealth) {
            if (childExited) break; // 子进程秒退：立即进入换端口/报错流程
            await new Promise((r) => setTimeout(r, 250));
            lastH = await fetchJson(entryBase + "/health", 1000);
            if (lastH.status === 200 && lastH.data && lastH.data.ok === true && lastH.data.consoleMarker === CONSOLE_MARKER && normPath(lastH.data.root || "") === normPath(target)) {
              okHealth = true; break;
            }
          }
          if (okHealth) {
            releaseReservation(reservationFile); reservationFile = null;
            report.health = lastH.data;
            report.sidecarPid = lastH.data.pid;
            break;
          }
          let tail = "";
          try { tail = fs.readFileSync(logPath, "utf8").slice(lastLogPos).slice(-300).replace(/\s+/g, " "); } catch { /* ignore */ }
          if (attempt < 4) {
            // 若当前端口已被别的进程抢走，换一个新端口重试；否则也换端口排除端口残留
            releaseReservation(reservationFile);
            const nextP = await pickFreshPort();
            if (nextP) {
              consolePort = nextP.port; reservationFile = nextP.reservationFile;
              step(`侧车端口重试（第 ${attempt} 次）`, "WARN", `子进程未能监听原端口（exit=${exitCode}），换用 ${consolePort} 重试：${tail.slice(0, 120)}`);
              continue;
            }
          }
          step("侧车启动", "FAIL", `侧车未就绪（exit=${exitCode}）：${entryBase}/health 未返回本项目 consoleMarker（日志尾部：${tail.slice(0, 220)}）`);
          report.health = lastH && lastH.data ? lastH.data : null;
          report.sidecarPid = lastPid;
        }
        if (okHealth) step("侧车启动", "PASS", `${entryBase}/health ok pid=${report.sidecarPid} mode=${report.health?.mode}`);
        releaseReservation(reservationFile); reservationFile = null;
      }
    }
    report.entryUrl = entryBase;

    // ---------- 6) 动态契约校验 + 六页只读深度校验 ----------
    if (!dryRun && mode !== "native-direct" && noStart) {
      step("契约校验", "WARN", "未启动侧车（--no-start/dry-run），跳过校验");
    } else if (!dryRun || mode === "native-direct") {
      const checker = path.join(target, "backend-contract", "check-contract.mjs");
      if (fs.existsSync(checker)) {
        const cr = runNode(checker, ["--base", entryBase, "--json"], target, 150000);
        const cj = parseJsonLoose(cr.stdout);
        if (cj && typeof cj.passed === "number" && typeof cj.failed === "number") {
          const total = typeof cj.total === "number" ? cj.total : (cj.passed + cj.failed);
          report.contract = { total, passed: cj.passed, failed: cj.failed, contractVersion: cj.contractVersion || "", fails: (cj.results || []).filter((x) => !x.ok).map((x) => ({ path: x.path, status: x.status, errors: x.errors })) };
          step(`契约只读校验（${cj.contractVersion || "?"}）`, cj.failed === 0 ? "PASS" : "FAIL", `${cj.passed}/${total} 通过${cj.failed ? "；失败: " + report.contract.fails.map((f) => `${f.path}(HTTP ${f.status})`).join(", ") : ""}`);
        } else {
          report.contract = { total: 0, passed: 0, failed: 1, error: (cr.stderr || cr.stdout || cr.error || "check-contract 无输出").slice(0, 300) };
          step("契约只读校验", "FAIL", report.contract.error);
        }
      } else step("契约只读校验", "WARN", "目标项目缺少 backend-contract/check-contract.mjs");

      const dcArgs = ["--base", entryBase, "--template-root", effectiveTemplateRoot, "--project-name", brandName, "--web-dir", path.join(target, webDir), "--json"];
      if (hooksRan.length) dcArgs.push("--allow-customized-html");
      const dr = runNode(deepCheckScript, dcArgs, effectiveTemplateRoot, 150000);
      const dj = parseJsonLoose(dr.stdout);
      if (dj && typeof dj.fail === "number") {
        report.deep = { pass: dj.pass, warn: dj.warn, fail: dj.fail, pageOrder: dj.pageOrder, pages: dj.pages };
        const failedRows = [];
        for (const p of dj.pages || []) for (const r of p.rows || []) if (r.status === "FAIL") failedRows.push(`${p.page}/${r.name}${r.detail ? "(" + r.detail + ")" : ""}`);
        step("六页只读深度校验", dj.fail === 0 ? "PASS" : "FAIL", `PASS ${dj.pass} / WARN ${dj.warn} / FAIL ${dj.fail}${failedRows.length ? "；失败: " + failedRows.slice(0, 6).join(" | ") : ""}`);
      } else {
        report.deep = { pass: 0, warn: 0, fail: 1, error: (dr.stderr || dr.stdout || dr.error || "deep-check 无输出").slice(0, 300) };
        step("六页只读深度校验", "FAIL", report.deep.error);
      }

      if (writeCheck) {
        const wr = runNode(deepCheckScript, [...dcArgs, "--write"], effectiveTemplateRoot, 150000);
        const wj = parseJsonLoose(wr.stdout);
        if (wj && typeof wj.fail === "number") {
          report.deepWrite = { pass: wj.pass, warn: wj.warn, fail: wj.fail, pages: wj.pages };
          const failedRows = [];
          for (const p of wj.pages || []) for (const r of p.rows || []) if (r.status === "FAIL") failedRows.push(`${p.page}/${r.name}(${r.detail || ""})`);
          step("六页非破坏性写往返", wj.fail === 0 ? "PASS" : "FAIL", `PASS ${wj.pass} / WARN ${wj.warn} / FAIL ${wj.fail}${failedRows.length ? "；失败: " + failedRows.slice(0, 5).join(" | ") : ""}`);
        } else step("六页非破坏性写往返", "FAIL", (wr.stderr || wr.stdout || "无输出").slice(0, 300));
      }
    }

    // ---------- 7) 幂等写入 AGENTS.md 升级钩子（指向项目内稳定入口） + 报告 ----------
    if (!dryRun) {
      const embeddedUpgrade = path.join(embeddedDir, "upgrade.mjs");
      if (fs.existsSync(embeddedUpgrade)) {
        try {
          const hook = ensureAgentsMd(target, target, embeddedUpgrade);
          step("升级钩子", "PASS", hook ? "AGENTS.md 已写入/更新「升级」两字触发块（指向项目内稳定入口 tools/blueprint/upgrade.mjs，旧版钩子已清理）" : "AGENTS.md 升级钩子已是最新");
        } catch (e) {
          step("升级钩子", "WARN", `AGENTS.md 写入失败: ${e?.message || e}`);
        }
      } else {
        step("升级钩子", "WARN", "未找到内嵌升级脚本，未写 AGENTS.md 钩子");
      }
    }
    const failed = report.steps.some((s) => s.status === "FAIL");
    return finish(report, asJson, failed ? 1 : 0, dryRun);
  } finally {
    releaseReservation(reservationFile);
  }
}

function finish(report, asJson, exitCode, dryRun = false) {
  const target = report.target;
  const embeddedUpgrade = path.join(target, "tools", "blueprint", "upgrade.mjs").split(path.sep).join("/");
  if (!dryRun) {
    try {
      const md = [
        `# 升级报告 — ${report.name}`, "",
        `- 时间: ${report.at}`,
        `- 目录: ${report.target}`,
        `- 本次模板源: ${report.templateRoot}`,
        `- 技术栈: ${report.stack}`,
        `- 模式: ${report.mode}${report.adapterKind ? " (" + report.adapterKind + ")" : ""}`,
        `- 锁定模式: ${report.modeLocked ? "yes" : "no"}`,
        `- 入口: ${report.entryUrl || "-"}`,
        `- 控制台端口: ${report.consolePort ?? "-"}`,
        `- 上游: ${report.upstream || "-"}`,
        `- 契约: ${report.contract ? `${report.contract.passed}/${report.contract.total}` : "未运行"}`,
        `- 六页只读: ${report.deep ? `PASS ${report.deep.pass} / WARN ${report.deep.warn} / FAIL ${report.deep.fail}` : "未运行"}`,
        ...(report.deepWrite ? [`- 六页写往返: PASS ${report.deepWrite.pass} / WARN ${report.deepWrite.warn} / FAIL ${report.deepWrite.fail}`] : []),
        "", "## 执行步骤", "", "| 步骤 | 状态 | 说明 |", "|---|---|---|",
        ...report.steps.map((s) => `| ${s.step} | ${s.status || "-"} | ${String(s.detail || "").replace(/\|/g, "\\|")} |`),
        "", "## 后续", "",
        "在本项目输入「升级」两个字，或执行（使用项目内稳定入口，原模板移动/不在本机也能跑）：", "", "```bash",
        `node "${embeddedUpgrade}" "${target.split(path.sep).join("/")}"`, "```", "",
        "项目专属微调写 `project-adapter.mjs`（后端，升级永不覆盖）与 `project-adapter.json` 的 `postUpgrade`（升级后项目脚本）。", "",
      ];
      fs.writeFileSync(path.join(target, "UPGRADE_REPORT.md"), md.join("\n"), "utf8");
      fs.writeFileSync(path.join(target, "UPGRADE_REPORT.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
    } catch (e) { console.error("[升级] 写报告失败:", e.message || e); }
  }
  if (asJson) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`[升级] 完成: 模式=${report.mode} 入口=${report.entryUrl || "-"} 契约=${report.contract ? `${report.contract.passed}/${report.contract.total}` : "-"} 六页FAIL=${report.deep ? report.deep.fail : "-"}`);
    if (!dryRun) console.log(`[升级] 报告: ${path.join(target, "UPGRADE_REPORT.md")}`);
  }
  return exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  upgradeProject().then((code) => process.exit(typeof code === "number" ? code : 0)).catch((e) => {
    const msg = e && e.message ? e.message : String(e);
    if (process.argv.includes("--json")) console.log(JSON.stringify({ ok: false, error: msg, steps: [{ step: "升级异常", status: "FAIL", detail: msg }] }));
    else console.error("[升级] 失败:", e && e.stack && e.exitCode !== 2 ? e.stack : msg);
    process.exit(e && e.exitCode ? e.exitCode : 3);
  });
}
