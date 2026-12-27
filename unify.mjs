#!/usr/bin/env node
/**
 * 批量编排器（面向几十个项目）：所有落地与验收一律委托 upgrade.mjs / deep-check.mjs。
 *
 * 用法：
 *   node unify.mjs scan   [--root <目录>] [--only a,b] [--json]
 *   node unify.mjs apply  [--root <目录>] [--only a,b] [--mode auto|local|proxy|adapter] [--write-check] [--dry-run] [--concurrency 3]
 *   node unify.mjs verify [--root <目录>] [--only a,b] [--write] [--concurrency 4] [--json]
 *   node unify.mjs all    [--root <目录>] [--only a,b] [--write-check] [--concurrency 3]
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isTemplateRoot } from "./install.mjs";

const TEMPLATE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = process.env.WB_GATEWAY_ROOT || "";
const SKIP = new Set(["node_modules", "reports", "docs", "doc", "tools", "scripts", "logs", "backups", "dist", "build", "archive", "temp", "tmp", "legacy", "frontend", "generic-backend", "backend-contract", "backend-blueprint", "tests", "web", "gw"]);
const UPGRADE = path.join(TEMPLATE_ROOT, "upgrade.mjs");
const REPORTS_DIR = path.join(TEMPLATE_ROOT, "reports");
const DEEP_CHECK = path.join(TEMPLATE_ROOT, "deep-check.mjs");

function arg(name, fallback = "") {
  const eq = process.argv.find((a) => a.startsWith("--" + name + "="));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf("--" + name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return fallback;
}
const ROOT = path.resolve(arg("root", DEFAULT_ROOT || path.resolve(TEMPLATE_ROOT, "..")));
const ONLY = arg("only", "").split(",").map((s) => s.trim()).filter(Boolean);
const DRY = process.argv.includes("--dry-run");
const AS_JSON = process.argv.includes("--json");
const WRITE_CHECK = process.argv.includes("--write-check") || process.argv.includes("--write");
const FORCED_MODE = arg("mode", "auto");
const CONCURRENCY = Math.max(1, Math.min(8, Number(arg("concurrency", "3")) || 3));
const cmd = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "scan";

const readJson = (p, fb = null) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fb; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 判断子目录是否像真实项目（避免把 docs/tools/reports/backups 等辅助目录升级成网关项目） */
function looksLikeProject(dir) {
  const markers = ["package.json", "go.mod", "Cargo.toml", "pyproject.toml", "requirements.txt", "pom.xml", "build.gradle", "project.json", "console.config.json", "project-adapter.json", "project-adapter.mjs", ".template-blueprint-applied.json"];
  if (markers.some((m) => fs.existsSync(path.join(dir, m)))) return true;
  if (fs.existsSync(path.join(dir, "web")) || fs.existsSync(path.join(dir, "gw"))) return true;
  try { if (fs.readdirSync(dir).some((f) => /\.(exe|vbs)$/i.test(f))) return true; } catch { /* ignore */ }
  return false;
}

function countBuddySubInstances(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink() && fs.existsSync(path.join(dir, e.name, "buddy-switch.exe"))).length;
  } catch { return 0; }
}
function isContainerDir(dir) {
  if (fs.existsSync(path.join(dir, "buddy-switch.exe")) || fs.existsSync(path.join(dir, "console.config.json")) || fs.existsSync(path.join(dir, "project.json")) || fs.existsSync(path.join(dir, "package.json"))) return false;
  return countBuddySubInstances(dir) >= 2;
}

function listProjects() {
  if (!fs.existsSync(ROOT)) return [];
  const out = [];
  for (const ent of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (SKIP.has(ent.name) || ent.name.startsWith(".") || ent.name.startsWith("backup")) continue;
    if (ONLY.length && !ONLY.includes(ent.name)) continue;
    const full = path.join(ROOT, ent.name);
    if (path.resolve(full) === path.resolve(TEMPLATE_ROOT)) continue;
    if (isTemplateRoot(full)) { console.log(`[skip] ${ent.name}: 是模板蓝本目录，不作为项目升级`); continue; }
    if (isContainerDir(full)) { console.log(`[skip] ${ent.name}: 是多实例容器目录（含多个 buddy-switch 子实例），请对具体子实例目录升级`); continue; }
    if (!looksLikeProject(full)) continue;
    out.push(ent.name);
  }
  return out.sort();
}

function scanOne(name) {
  const dir = path.join(ROOT, name);
  const cfg = readJson(path.join(dir, "console.config.json"), {}) || {};
  const pa = readJson(path.join(dir, "project-adapter.json"), {}) || {};
  const proj = readJson(path.join(dir, "project.json"), {}) || {};
  return {
    name,
    web: fs.existsSync(path.join(dir, "web", "index.html")),
    contract: fs.existsSync(path.join(dir, "backend-contract", "api-contract.json")),
    genericBackend: fs.existsSync(path.join(dir, "generic-backend", "server.mjs")),
    customAdapter: fs.existsSync(path.join(dir, "project-adapter.mjs")),
    consoleMode: cfg.mode || "", consolePort: cfg.port || null, upstream: cfg.upstream || "", nativeDirect: cfg.nativeDirect === true,
    adapterKind: pa.kind || "", scope: pa.scope || proj.id || "", provider: pa.provider || proj.provider || "",
  };
}

function cleanEnv() {
  const env = { ...process.env, NODE_OPTIONS: "" };
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  else delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
function runNodeAsync(script, args, cwd, timeoutMs = 900000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [script, ...args], { cwd, env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) { resolve({ status: -1, stdout: "", stderr: "", error: e.message || String(e) }); return; }
    let out = "", err = "", timedOut = false;
    child.stdout.on("data", (d) => { if (out.length < 32 * 1024 * 1024) out += d.toString(); });
    child.stderr.on("data", (d) => { if (err.length < 8 * 1024 * 1024) err += d.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(child.pid, "SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ status: -1, stdout: out, stderr: err, error: e.message || String(e) }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: timedOut ? -2 : (code ?? -1), stdout: out, stderr: err, error: timedOut ? `超时 ${Math.round(timeoutMs / 1000)}s 已终止` : "" });
    });
  });
}
function parseJsonLoose(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* ignore */ }
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* ignore */ } }
  return null;
}
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      out[cur] = await fn(items[cur], cur);
    }
  }));
  return out;
}

function cmdScan() {
  const rows = listProjects().map(scanOne);
  if (AS_JSON) { console.log(JSON.stringify(rows, null, 2)); return; }
  console.log(`项目根: ${ROOT}（识别到 ${rows.length} 个项目）`);
  for (const r of rows) {
    console.log(`${r.name.padEnd(18)} 模式=${(r.consoleMode || "-").padEnd(7)} 端口=${String(r.consolePort ?? "-").padEnd(6)} 适配=${(r.adapterKind || "-").padEnd(12)} 微调=${r.customAdapter ? "yes" : "-"} 前端=${r.web ? "yes" : "-"} 通用后端=${r.genericBackend ? "yes" : "-"} 契约=${r.contract ? "yes" : "-"}`);
  }
}

async function cmdApply() {
  const projects = listProjects();
  console.log(`[apply] 开始批量升级 ${projects.length} 个项目（并发度 ${CONCURRENCY}，单项目超时 900s）...`);
  const results = await mapLimit(projects, CONCURRENCY, async (name) => {
    const dir = path.join(ROOT, name);
    const args = [dir, "--json"];
    if (FORCED_MODE !== "auto") args.push("--mode", FORCED_MODE);
    if (WRITE_CHECK) args.push("--write-check");
    if (DRY) args.push("--dry-run");
    const r = await runNodeAsync(UPGRADE, args, TEMPLATE_ROOT, 900000);
    const rep = parseJsonLoose(r.stdout);
    const row = { name, exit: r.status, mode: rep?.mode || "", entry: rep?.entryUrl || "", consolePort: rep?.consolePort || null, contract: rep?.contract || null, deep: rep?.deep ? { pass: rep.deep.pass, warn: rep.deep.warn, fail: rep.deep.fail } : null, error: rep ? (rep.steps || []).filter((s) => s.status === "FAIL").map((s) => `${s.step}:${s.detail}`).join(" | ") : (r.error || r.stderr || r.stdout || "").slice(0, 300), report: rep };
    console.log(`[apply] ${name}: exit=${r.status} 模式=${row.mode || "?"} 入口=${row.entry || "-"} 契约=${row.contract ? `${row.contract.passed}/${row.contract.total}` : "-"} 六页FAIL=${row.deep ? row.deep.fail : "-"}${row.error ? " ERR=" + row.error.slice(0, 160) : ""}`);
    return row;
  });
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORTS_DIR, "unify-report.json"), JSON.stringify({ generatedAt: new Date().toISOString(), root: ROOT, action: "apply", concurrency: CONCURRENCY, results }, null, 2) + "\n", "utf8");
  const failed = results.filter((r) => r.exit !== 0);
  console.log(`[apply] 汇总: 成功 ${results.length - failed.length}/${results.length}，失败 ${failed.length}${failed.length ? "（" + failed.map((f) => f.name).join(", ") + "）" : ""}`);
  if (failed.length) process.exitCode = 1;
  return results;
}

async function cmdVerify() {
  const projects = listProjects();
  const results = await mapLimit(projects, CONCURRENCY, async (name) => {
    const dir = path.join(ROOT, name);
    const cfg = readJson(path.join(dir, "console.config.json"), {}) || {};
    const applied = readJson(path.join(dir, ".template-blueprint-applied.json"), {}) || {};
    const pa = readJson(path.join(dir, "project-adapter.json"), {}) || {};
    const lastRep = readJson(path.join(dir, "UPGRADE_REPORT.json"), {}) || {};
    let port = Number(cfg.port) || 0;
    if (cfg.nativeDirect === true && cfg.upstream) { try { port = Number(new URL(cfg.upstream).port) || port; } catch { /* ignore */ } }
    const base = lastRep.entryUrl && cfg.nativeDirect === true ? lastRep.entryUrl : `http://127.0.0.1:${port}`;
    const brand = applied.projectName || lastRep.brandName || cfg.name || name;
    const hasCustomHtml = !!(pa.postUpgrade || fs.existsSync(path.join(dir, "project-post-upgrade.mjs")));
    const args = ["--base", base, "--template-root", TEMPLATE_ROOT, "--project-name", brand, "--web-dir", path.join(dir, cfg.webDir || "web"), "--json"];
    if (hasCustomHtml) args.push("--allow-customized-html");
    if (WRITE_CHECK) args.push("--write");
    const r = await runNodeAsync(DEEP_CHECK, args, TEMPLATE_ROOT, 240000);
    const dj = parseJsonLoose(r.stdout);
    const row = { name, base, exit: r.status, ok: r.status === 0 && !!dj && dj.fail === 0, pass: dj?.pass ?? null, warn: dj?.warn ?? null, fail: dj?.fail ?? null, pages: dj?.pages || [], error: dj && r.status === 0 ? "" : (dj ? `deep-check exit=${r.status} fail=${dj.fail}` : (r.stderr || r.stdout || r.error || "").slice(0, 300)) };
    console.log(`[verify] ${name}: ${row.error ? "ERR " + row.error : `PASS ${row.pass} / WARN ${row.warn} / FAIL ${row.fail}`}`);
    if (dj && dj.fail > 0) for (const p of dj.pages) for (const x of p.rows) if (x.status === "FAIL") console.log(`    FAIL [${p.page}] ${x.name} — ${x.detail || ""}`);
    return row;
  });
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  if (AS_JSON) console.log(JSON.stringify(results, null, 2));
  fs.writeFileSync(path.join(REPORTS_DIR, "unify-report.json"), JSON.stringify({ generatedAt: new Date().toISOString(), root: ROOT, action: "verify", results }, null, 2) + "\n", "utf8");
  const md = ["# 统一网关逐页巡检报告", "", `生成时间: ${new Date().toISOString()}`, "", "| 项目 | 地址 | 通过 | 警告 | 失败 | 异常 |", "|---|---|---|---|---|---|",
    ...results.map((r) => `| ${r.name} | ${r.base} | ${r.pass ?? "-"} | ${r.warn ?? "-"} | ${r.fail ?? "-"} | ${r.error || "-"} |`)];
  fs.writeFileSync(path.join(REPORTS_DIR, "unify-report.md"), md.join("\n") + "\n", "utf8");
  if (results.some((r) => r.exit !== 0 || r.error || (r.fail || 0) > 0)) process.exitCode = 1;
  return results;
}

(async () => {
  if (cmd === "scan") cmdScan();
  else if (cmd === "apply") await cmdApply();
  else if (cmd === "verify") await cmdVerify();
  else if (cmd === "all") { await cmdApply(); const applyFailed = process.exitCode === 1; await cmdVerify(); if (applyFailed) process.exitCode = 1; }
  else { console.error(`未知命令: ${cmd}（可用: scan | apply | verify | all）`); process.exit(2); }
})();
