#!/usr/bin/env node
/**
 * WorkBuddy 实装蓝本 · 前端/契约/通用后端安装器（upgrade.mjs 与 CLI 共用同一实现）。
 *
 * 特性：
 *  - 运行时动态读取模板当前磁盘的 frontend/、backend-contract/、generic-backend/（不写死哈希或契约项数）。
 *  - 绝不使用 fs.cpSync（Node 22 Windows 对中文源路径 cpSync 触发原生崩溃 0xC0000409），改用手写递归 copyFileSync。
 *  - 前置覆盖 web/（index.html 只做品牌位替换，不动布局/脚本逻辑）；旧前端若有差异先备份到 backup_before_upgrade_<时间>/。
 *  - 不覆盖项目已有 project-adapter.mjs 与 data/ 数据；console.config.json / project-adapter.json 做保留式合并。
 *  - 生成独立命名的启动脚本 start-unified-console.cmd / .sh（绝不覆盖项目原有「启动网关.bat / 开启网关.vbs」等脚本）。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brandIndexHtml } from "./brand.mjs";

const TEMPLATE_ROOT = path.dirname(fileURLToPath(import.meta.url));
export const FRONTEND_FILES = ["index.html", "ui-shell.css", "ui-shell.js", "quick-icon.png"];

/** 是否为完整模板根（含前端母本与通用后端源码） */
export function isTemplateRoot(dir) {
  try {
    return fs.existsSync(path.join(dir, "frontend", "index.html"))
      && fs.existsSync(path.join(dir, "brand.mjs"))
      && fs.existsSync(path.join(dir, "install.mjs"))
      && fs.existsSync(path.join(dir, "upgrade.mjs"))
      && fs.existsSync(path.join(dir, "generic-backend", "server.mjs"));
  } catch { return false; }
}

export function embeddedBlueprintDir(targetDir) { return path.join(targetDir, "tools", "blueprint"); }

/** 把运行所需的最小完整蓝图集缓存到项目内 tools/blueprint/，供项目 AGENTS.md 钩子独立/离线复跑升级。 */
export function syncEmbeddedBlueprint(sourceTemplateRoot, targetDir, dryRun = false) {
  const src = path.resolve(sourceTemplateRoot);
  if (normPath(src) === normPath(embeddedBlueprintDir(targetDir))) return embeddedBlueprintDir(targetDir);
  if (!isTemplateRoot(src)) throw new Error("源目录不是有效模板蓝本: " + src);
  const dst = embeddedBlueprintDir(targetDir);
  if (!dryRun) fs.mkdirSync(dst, { recursive: true });
  for (const f of ["upgrade.mjs", "install.mjs", "brand.mjs", "deep-check.mjs"]) {
    const s = path.join(src, f);
    if (fs.existsSync(s) && !dryRun) fs.copyFileSync(s, path.join(dst, f));
  }
  if (!dryRun) {
    copyTreeSafe(path.join(src, "frontend"), path.join(dst, "frontend"), { pruneStale: true });
    copyTreeSafe(path.join(src, "backend-contract"), path.join(dst, "backend-contract"), { pruneStale: true });
    copyTreeSafe(path.join(src, "generic-backend"), path.join(dst, "generic-backend"), { skipNames: new Set(["data", "logs", "node_modules"]), pruneStale: true });
    // 同步一体化自适应打磨章程到自包含缓存（离线/换机后项目 AGENTS 钩子仍能读取同一份打磨规则）
    const playbookSrc = path.join(src, "docs", "AUTONOMOUS_UPGRADE_PLAYBOOK.md");
    if (fs.existsSync(playbookSrc)) {
      fs.mkdirSync(path.join(dst, "docs"), { recursive: true });
      fs.copyFileSync(playbookSrc, path.join(dst, "docs", "AUTONOMOUS_UPGRADE_PLAYBOOK.md"));
    }
    fs.writeFileSync(path.join(dst, ".blueprint-cache.json"), JSON.stringify({ embeddedCache: true, projectRoot: path.resolve(targetDir), cachedAt: new Date().toISOString(), sourceTemplateRoot: src }, null, 2) + "\n", "utf8");
  }
  return dst;
}

export function sha256Buf(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }
export function sha256File(p) { try { return sha256Buf(fs.readFileSync(p)); } catch { return ""; } }
export function readJson(p, fb = null) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fb; } }
export function normPath(p) {
  if (p === undefined || p === null || String(p).trim() === "") return "";
  const r = path.resolve(String(p));
  return process.platform === "win32" ? r.replace(/\//g, "\\").toLowerCase() : r;
}
export function isPathInside(child, parent) {
  const c = normPath(child), p = normPath(parent);
  if (!c || !p) return false;
  const sep = process.platform === "win32" ? "\\" : "/";
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}
export function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(obj, null, 2) + "\n";
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, text, "utf8");
  try { fs.renameSync(tmp, file); } catch { try { fs.unlinkSync(tmp); } catch {} fs.writeFileSync(file, text, "utf8"); }
}
export function readJsonState(p) {
  let raw;
  try { raw = fs.readFileSync(p, "utf8"); } catch (e) { return { exists: e.code !== "ENOENT", ok: e.code === "ENOENT", value: null, error: e.code === "ENOENT" ? "" : e.message }; }
  try { const v = JSON.parse(raw); return { exists: true, ok: true, value: v }; } catch (e) { return { exists: true, ok: false, value: null, error: e.message }; }
}

/** 手写递归复制：绕开 Node 22 中文路径 fs.cpSync 原生崩溃；支持目录/文件名排除；同步清理目标端模板已移除的陈旧代码文件。 */
export function copyTreeSafe(src, dst, { skipNames = new Set(), pruneStale = false, dryRun = false } = {}) {
  if (!fs.existsSync(src)) return;
  const s = fs.statSync(src);
  if (s.isFile()) {
    if (!dryRun) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); }
    return;
  }
  if (!dryRun) {
    try { if (fs.lstatSync(dst).isSymbolicLink()) fs.unlinkSync(dst); } catch { /* 不存在 */ }
    fs.mkdirSync(dst, { recursive: true });
  }
  const srcNames = new Set(fs.readdirSync(src, { withFileTypes: true }).filter((e) => !skipNames.has(e.name)).map((e) => e.name));
  for (const name of srcNames) {
    const sp = path.join(src, name), dp = path.join(dst, name);
    const ent = fs.lstatSync(sp); // lstat 不跟随符号链接，避免穿越到项目外部写文件
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) copyTreeSafe(sp, dp, { skipNames, pruneStale, dryRun });
    else if (ent.isFile() && !dryRun) {
      fs.mkdirSync(path.dirname(dp), { recursive: true });
      try { if (fs.lstatSync(dp).isSymbolicLink()) fs.unlinkSync(dp); } catch { /* 目标不存在 */ }
      fs.copyFileSync(sp, dp);
    }
  }
  if (pruneStale && !dryRun && fs.existsSync(dst)) {
    // 只逐个删除“模板里已不存在”的文件并清理空目录；绝不触碰 skipNames（data/logs/node_modules）或整目录递归删除
    for (const ent of fs.readdirSync(dst, { withFileTypes: true })) {
      if (skipNames.has(ent.name) || srcNames.has(ent.name)) continue;
      const dp = path.join(dst, ent.name);
      try {
        if (ent.isDirectory()) {
          const innerSkip = new Set(skipNames);
          // 目录在模板中已整体移除：仍跳过 data/logs/node_modules 等保护名
          pruneDirectoryContents(dp, innerSkip);
          const remain = fs.readdirSync(dp);
          if (!remain.length) fs.rmdirSync(dp);
        } else if (ent.isFile()) fs.unlinkSync(dp);
      } catch { /* 文件被占用时保留，不影响新代码 */ }
    }
  }
}

function pruneDirectoryContents(dir, skipNames) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skipNames.has(ent.name) || ent.isSymbolicLink()) continue; // 绝不顺符号链接删外部目录
    const p = path.join(dir, ent.name);
    try {
      if (ent.isDirectory()) { pruneDirectoryContents(p, skipNames); if (!fs.readdirSync(p).length) fs.rmdirSync(p); }
      else if (ent.isFile()) fs.unlinkSync(p);
    } catch { /* ignore */ }
  }
}

/** 从模板当前磁盘的 frontend/index.html 计算品牌替换后的期望字节。 */
export function getExpectedFrontend(templateRoot, projectName) {
  const map = new Map();
  for (const f of FRONTEND_FILES) {
    const src = path.join(templateRoot, "frontend", f);
    if (!fs.existsSync(src)) throw new Error("模板缺少前端资产: " + src);
    const raw = fs.readFileSync(src);
    map.set(f, f === "index.html" ? Buffer.from(brandIndexHtml(raw.toString("utf8"), projectName), "utf8") : raw);
  }
  return map;
}

export function writeLaunchScripts(targetDir, port, dryRun = false) {
  // 不写死 --port：server.mjs 实时读取 console.config.json.port（端口后续调整时启动脚本不会跑错）
  // 使用 --no-warnings（Node 6+ 均支持）而非 --disable-warning（仅 Node 20.11+/21.3+ 支持）
  const cmd = [
    "@echo off",
    "chcp 65001 >nul",
    "cd /d \"%~dp0\"",
    "echo [Unified Console] 端口以 console.config.json 的 port 为准，关闭本窗口即停止控制台",
    `node --no-warnings "generic-backend\\server.mjs" --root "%~dp0."`,
    "",
  ].join("\r\n");
  const sh = [
    "#!/usr/bin/env bash",
    "cd \"$(dirname \"$0\")\"",
    "echo \"[Unified Console] 端口以 console.config.json 的 port 为准\"",
    "exec node --no-warnings generic-backend/server.mjs --root \"$(pwd)\"",
    "",
  ].join("\n");
  if (!dryRun) {
    fs.writeFileSync(path.join(targetDir, "start-unified-console.cmd"), cmd, "utf8");
    fs.writeFileSync(path.join(targetDir, "start-unified-console.sh"), sh, "utf8");
    try { fs.chmodSync(path.join(targetDir, "start-unified-console.sh"), 0o755); } catch { /* ignore */ }
  }
}

/**
 * 核心落地：备份并覆盖 web/ 4 文件、backend-contract/、generic-backend/（不动 data/），合并配置。
 */
export function applyTemplateToProject({
  templateRoot = TEMPLATE_ROOT,
  targetDir,
  projectName,
  port,
  webDir = "web",
  configPatch = {},
  profilePatch = {},
  mergeExistingConfig = true,
  backupFrontend = true,
  writeScripts = true,
  dryRun = false,
} = {}) {
  const tRoot = path.resolve(templateRoot);
  const tDir = path.resolve(targetDir);
  if (normPath(tDir) === normPath(tRoot)) throw Object.assign(new Error("拒绝把模板应用到模板自身目录（请在目标项目上运行升级）"), { code: "TARGET_IS_TEMPLATE" });
  if (!fs.existsSync(tDir) || !fs.statSync(tDir).isDirectory()) throw new Error("目标项目目录不存在: " + tDir);

  const name = String(projectName || "").trim() || path.basename(tDir);
  const expected = getExpectedFrontend(tRoot, name);
  const expectedHtmlSha = sha256Buf(expected.get("index.html"));

  // 1) 备份与覆盖 web/ 前端资产（web 若为符号链接先备份内容再解除链接为真实目录，防多项目共享软链互相覆盖品牌）
  const webAbs = path.isAbsolute(webDir) ? webDir : path.join(tDir, webDir);
  let webIsSymlink = false;
  try { webIsSymlink = fs.lstatSync(webAbs).isSymbolicLink(); } catch { /* 不存在 */ }
  let changed = webIsSymlink, hadOldFrontend = false;
  for (const f of FRONTEND_FILES) {
    const dst = path.join(webAbs, f);
    const exists = fs.existsSync(dst);
    if (exists) hadOldFrontend = true;
    const oldHash = exists ? sha256File(dst) : "";
    if (oldHash !== sha256Buf(expected.get(f))) changed = true;
  }

  // 2) 全量备份（前端 + generic-backend 代码 + backend-contract + 配置），覆盖前保底可回滚；统一放 backups/blueprint-* 仅留最近 5 份
  let webBackupDir = "";
  if (!dryRun) {
    const hasCode = fs.existsSync(path.join(tDir, "generic-backend")) || fs.existsSync(path.join(tDir, "backend-contract"));
    if (backupFrontend && (changed || hasCode || hadOldFrontend)) {
      try {
        const backupsRoot = path.join(tDir, "backups");
        fs.mkdirSync(backupsRoot, { recursive: true });
        const ts = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 18);
        const bdir = path.join(backupsRoot, `blueprint-${ts}-${Math.random().toString(36).slice(2, 5)}`);
        if (hadOldFrontend) {
          for (const f of FRONTEND_FILES) {
            const old = path.join(webAbs, f);
            if (fs.existsSync(old)) { const bweb = path.join(bdir, webDir); fs.mkdirSync(bweb, { recursive: true }); fs.copyFileSync(old, path.join(bweb, f)); }
          }
        }
        copyTreeSafe(path.join(tDir, "generic-backend"), path.join(bdir, "generic-backend"), { skipNames: new Set(["data", "logs", "node_modules", "__pycache__"]) });
        copyTreeSafe(path.join(tDir, "backend-contract"), path.join(bdir, "backend-contract"));
        for (const fn of ["console.config.json", "project-adapter.json"]) {
          const fp = path.join(tDir, fn);
          if (fs.existsSync(fp)) { fs.mkdirSync(bdir, { recursive: true }); fs.copyFileSync(fp, path.join(bdir, fn)); }
        }
        webBackupDir = bdir;
        const ours = fs.readdirSync(backupsRoot).filter((n) => n.startsWith("blueprint-")).sort();
        while (ours.length > 5) {
          const victim = path.join(backupsRoot, ours.shift());
          if (victim.startsWith(backupsRoot + path.sep)) {
            pruneDirectoryContents(victim, new Set());
            if (fs.existsSync(victim)) fs.rmdirSync(victim);
          }
        }
      } catch { /* 备份失败不阻断落地 */ }
    }
    if (webIsSymlink) fs.unlinkSync(webAbs);
    fs.mkdirSync(webAbs, { recursive: true });
  }
  for (const [f, buf] of expected.entries()) {
    if (!dryRun) fs.writeFileSync(path.join(webAbs, f), buf);
  }

  // 3) 同步 backend-contract/ 与 generic-backend/（代码覆盖并清理陈旧代码文件，绝不触碰 data/、logs/）
  copyTreeSafe(path.join(tRoot, "backend-contract"), path.join(tDir, "backend-contract"), { pruneStale: true, dryRun });
  copyTreeSafe(path.join(tRoot, "generic-backend"), path.join(tDir, "generic-backend"), { skipNames: new Set(["data", "logs", "node_modules"]), pruneStale: true, dryRun });
  // deep-check.mjs 同步进目标 backend-contract/ 便于项目自包含运行
  if (fs.existsSync(path.join(tRoot, "deep-check.mjs")) && !dryRun) {
    fs.copyFileSync(path.join(tRoot, "deep-check.mjs"), path.join(tDir, "backend-contract", "deep-check.mjs"));
  }

  // 4) 合并 console.config.json（保留项目自定义字段，原子写入；断电损坏时备份原文件并从报告找回端口/模式）
  const cfgPath = path.join(tDir, "console.config.json");
  const cfgState = readJsonState(cfgPath);
  const oldCfg = mergeExistingConfig && cfgState.value && typeof cfgState.value === "object" ? cfgState.value : {};
  let cfgRecovered = false;
  if (cfgState.exists && !cfgState.ok) {
    cfgRecovered = true;
    if (!dryRun) { try { fs.copyFileSync(cfgPath, cfgPath + `.corrupt-${Date.now()}`); } catch { /* ignore */ } }
    const prevApplied = readJson(path.join(tDir, ".template-blueprint-applied.json"), {}) || {};
    const lastRep = readJson(path.join(tDir, "UPGRADE_REPORT.json"), {}) || {};
    if (!oldCfg.port && (prevApplied.port || lastRep.consolePort)) oldCfg.port = Number(prevApplied.port || lastRep.consolePort);
    if (!oldCfg.mode && (prevApplied.mode || lastRep.mode)) oldCfg.mode = prevApplied.mode || lastRep.mode;
    if (!oldCfg.upstream && lastRep.upstream) oldCfg.upstream = lastRep.upstream;
    if (!oldCfg.name && (prevApplied.projectName || lastRep.brandName)) oldCfg.name = prevApplied.projectName || lastRep.brandName;
  }
  const nextCfg = { ...oldCfg, ...configPatch };
  const embeddedMarker = path.join(tRoot, ".blueprint-cache.json");
  if (fs.existsSync(embeddedMarker)) {
    // 从内嵌缓存运行时绝不能把 templateRoot 覆盖成项目自己的 tools/blueprint（否则永远无法再回到主模板）
    const cacheInfo = readJson(embeddedMarker, {}) || {};
    const prevRoot = oldCfg.templateRoot && normPath(oldCfg.templateRoot) !== normPath(tRoot) ? oldCfg.templateRoot : (cacheInfo.sourceTemplateRoot || tRoot);
    nextCfg.templateRoot = prevRoot;
    nextCfg.embeddedTemplateRoot = tRoot;
  } else {
    nextCfg.templateRoot = tRoot;
  }
  nextCfg.webDir = webDir || oldCfg.webDir || "web";
  if (port) nextCfg.port = Number(port);
  if (!nextCfg.name) nextCfg.name = name;
  if (!dryRun) writeJsonAtomic(cfgPath, nextCfg);

  // 5) 合并 project-adapter.json（绝不触碰 project-adapter.mjs，原子写入）
  const paPath = path.join(tDir, "project-adapter.json");
  if (profilePatch && Object.keys(profilePatch).length) {
    const oldPa = mergeExistingConfig ? (readJson(paPath, {}) || {}) : {};
    const nextPa = { ...oldPa, ...profilePatch };
    if (!dryRun) writeJsonAtomic(paPath, nextPa);
  }

  // 6) 独立命名启动脚本与标记文件
  if (writeScripts) writeLaunchScripts(tDir, Number(nextCfg.port || port || 41790), dryRun);
  if (!dryRun) {
    writeJsonAtomic(path.join(tDir, ".template-blueprint-applied.json"), {
      templateRoot: nextCfg.templateRoot, appliedAt: new Date().toISOString(), projectName: name,
      port: Number(nextCfg.port || port), mode: nextCfg.mode || "local",
      expectedIndexSha256: expectedHtmlSha,
      contractSourceMtime: (() => { try { return fs.statSync(path.join(tRoot, "backend-contract", "api-contract.json")).mtimeMs; } catch { return 0; } })(),
    });
  }

  return { targetDir: tDir, projectName: name, port: Number(nextCfg.port || port), expectedHtmlSha, webBackupDir, config: nextCfg, cfgRecovered };
}

function arg(argv, name, fallback) {
  const i = argv.indexOf("--" + name);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith("--" + name + "="));
  return eq ? eq.slice(name.length + 3) : fallback;
}

export async function runCli(argv = process.argv.slice(2)) {
  const hasFlag = (n) => argv.includes("--" + n);
  const knownOpts = new Set(["--name", "--port", "--web-dir", "--mode", "--upstream", "--adapter-kind", "--template-root"]);
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) { if (knownOpts.has(argv[i])) i++; continue; }
    pos.push(argv[i]);
  }
  if (!pos[0]) { console.error("用法: node install.mjs <目标项目目录> [--name X] [--port N] [--mode local|proxy|adapter] [--upstream URL] [--start] [--dry-run]"); process.exit(2); }
  const targetDir = path.resolve(pos[0]);
  const projectName = String(arg(argv, "name", "")).trim() || path.basename(targetDir);
  const oldCfg = readJson(path.join(targetDir, "console.config.json"), {}) || {};
  const mode = arg(argv, "mode", oldCfg.mode || "local");
  const upstream = arg(argv, "upstream", oldCfg.upstream || "");
  const adapterKind = arg(argv, "adapter-kind", "");
  const webDir = arg(argv, "web-dir", oldCfg.webDir || "web");
  const dryRun = hasFlag("dry-run");
  const explicitPort = arg(argv, "port", "");

  // CLI --start 一律委托完整升级器（自动选空闲端口、安全替换自有侧车、执行 postUpgrade、契约与六页验收、写 AGENTS 钩子）
  if (hasFlag("start") && !dryRun) {
    const { spawnSync } = await import("node:child_process");
    const tpl = path.resolve(arg(argv, "template-root", TEMPLATE_ROOT));
    const uArgs = [path.join(tpl, "upgrade.mjs"), targetDir, "--name", projectName, "--mode", mode];
    if (explicitPort) uArgs.push("--port", String(explicitPort));
    if (upstream) uArgs.push("--upstream", upstream);
    if (adapterKind) uArgs.push("--adapter-kind", adapterKind);
    if (webDir && webDir !== "web") uArgs.push("--web-dir", webDir);
    if (hasFlag("write-check")) uArgs.push("--write-check");
    const env = { ...process.env, NODE_OPTIONS: "" };
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1"; else delete env.ELECTRON_RUN_AS_NODE;
    const r = spawnSync(process.execPath, uArgs, { cwd: tpl, stdio: "inherit", env, windowsHide: true });
    process.exit(r.status ?? 1);
    return;
  }

  const port = Number(explicitPort || oldCfg.port || 0) || 41790;
  const configPatch = { mode };
  if (upstream) configPatch.upstream = upstream;
  const profilePatch = adapterKind ? { kind: adapterKind, ...(upstream ? { upstream } : {}) } : {};

  try {
    const tpl = path.resolve(arg(argv, "template-root", TEMPLATE_ROOT));
    const r = applyTemplateToProject({ templateRoot: tpl, targetDir, projectName, port, webDir, configPatch, profilePatch, dryRun });
    console.log(`已${dryRun ? "(dry-run) " : ""}落地统一前端/契约/通用后端到 ${r.targetDir}，模式=${mode}，端口=${r.port}，index.html sha256=${r.expectedHtmlSha.slice(0, 16)}…`);
  } catch (e) {
    console.error("安装失败:", e.message || e);
    process.exit(1);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli();
}
