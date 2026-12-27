#!/usr/bin/env node
/**
 * 客户端逆向探测工具（re-client）—— 参考 Cockpit Tools 的多平台客户端接入方法：
 *   1) 平台注册表：列出已知 AI 客户端（WorkBuddy/CodeBuddy/Codex/Claude/ZCode/Qoder/Trae/豆包/Loomy/小浣熊…）
 *   2) 只读探测本机安装目录 / 数据目录 / 认证文件 / 模型目录 / 本地网关端口
 *   3) 输出「脱敏结构报告」：只记录路径、大小、字段名、数量、模型 id，不输出任何 token / cookie / 密钥值
 *
 * 用法：
 *   node tools/re-client.mjs [--json] [--out re-report.json] [--platform workbuddy,codex]
 *
 * 安全约束：本脚本永不打印/写出凭证值；文件内容只解析 JSON 顶层键与数组长度。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
function arg(name, fallback = "") {
  const eq = args.find((a) => a.startsWith("--" + name + "="));
  if (eq) return eq.slice(name.length + 3);
  const i = args.indexOf("--" + name);
  if (i >= 0 && args[i + 1] && !args[i + 1].startsWith("--")) return args[i + 1];
  return fallback;
}
const AS_JSON = args.includes("--json");
const OUT = arg("out", "");
const ONLY = arg("platform", "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, "AppData", "Roaming");
const LOCAL = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");

const PLATFORMS = [
  { id: "workbuddy", name: "WorkBuddy / CodeBuddy CN", roots: [path.join(LOCAL, "Programs", "WorkBuddy"), path.join(APPDATA, "WorkBuddy"), path.join(HOME, ".workbuddy"), path.join(LOCAL, "CodeBuddyExtension", "Data", "Public", "auth")], ports: [11301, 57896] },
  { id: "codebuddy", name: "CodeBuddy", roots: [path.join(APPDATA, "CodeBuddy"), path.join(LOCAL, "Programs", "CodeBuddy"), path.join(HOME, ".codebuddy")], ports: [] },
  { id: "codex", name: "Codex CLI / Desktop", roots: [path.join(HOME, ".codex"), path.join(APPDATA, "Codex")], ports: [] },
  { id: "claude", name: "Claude Desktop / Code", roots: [path.join(HOME, ".claude"), path.join(APPDATA, "Claude"), path.join(HOME, ".claude.json")], ports: [] },
  { id: "zcode", name: "ZCode", roots: [path.join(APPDATA, "ZCode"), path.join(HOME, ".zcode")], ports: [3000] },
  { id: "qoder", name: "Qoder", roots: [path.join(APPDATA, "Qoder"), path.join(HOME, ".qoder")], ports: [] },
  { id: "trae", name: "Trae / Trae CN", roots: [path.join(APPDATA, "Trae"), path.join(HOME, ".trae"), path.join(HOME, ".trae-cn")], ports: [] },
  { id: "doubao", name: "豆包", roots: [path.join(APPDATA, "Doubao"), path.join(HOME, ".doubao")], ports: [] },
  { id: "loomy", name: "Loomy", roots: [path.join(APPDATA, "Loomy"), path.join(HOME, ".loomy")], ports: [11302, 57897] },
  { id: "raccoon", name: "商汤小浣熊", roots: [path.join(APPDATA, "Raccoon"), path.join(HOME, ".xiaohuanxiong")], ports: [11303, 57898] },
  { id: "cockpit", name: "Cockpit Tools（参考实现）", roots: [path.join(HOME, ".cockpit_tools"), path.join(HOME, ".cockpit_tools_dev"), path.join(APPDATA, "com.jlcodes.cockpit-tools")], ports: [] },
];

function safeStat(p) {
  try { const s = fs.statSync(p); return { size: s.size, mtime: s.mtime.toISOString(), dir: s.isDirectory() }; } catch { return null; }
}
function describeJsonFile(p) {
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    if (Array.isArray(j)) return { type: "array", length: j.length, itemKeys: j[0] && typeof j[0] === "object" ? Object.keys(j[0]).slice(0, 30) : [] };
    if (j && typeof j === "object") return { type: "object", keys: Object.keys(j).slice(0, 40) };
    return { type: typeof j };
  } catch { return { type: "unparsable-json" }; }
}
// 只采语义化模型 ID 字段；剔除疑似凭证/邮箱/URL/长随机串，不回显任何可能含私密信息的字符串
const MODEL_KEYS = new Set(["model", "model_id", "modelId", "model_name", "modelName"]);
const SUSPICIOUS = /^(sk-|Bearer\s|ghp_|gho_|ghs_|eyJ|xox[baprs]-)|[A-Za-z0-9+/_=-]{24,}={0,2}$|[^\s@]+@[^\s@]+\.[^\s@]+|^https?:\/\//i;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{1,63}$/;
function collectModels(p) {
  const ids = new Set();
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    const walk = (o) => {
      if (Array.isArray(o)) {
        for (const x of o) if (x && typeof x === "object") walk(x);
      } else if (o && typeof o === "object") {
        for (const [k, v] of Object.entries(o)) {
          if (typeof v === "string" && MODEL_KEYS.has(k) && MODEL_ID_RE.test(v) && !SUSPICIOUS.test(v)) ids.add(v);
          else if (v && typeof v === "object") walk(v);
        }
      }
    };
    walk(j);
  } catch { /* ignore */ }
  return [...ids].slice(0, 80);
}
function scanRoot(root) {
  const st = safeStat(root);
  if (!st) return null;
  const rootInfo = { path: root, isDir: st.dir, size: st.size, files: [], entries: [] };
  if (!st.dir) return rootInfo;
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }).slice(0, 80); } catch { return rootInfo; }
  for (const ent of entries) {
    const p = path.join(root, ent.name);
    const s = safeStat(p);
    if (!s) continue;
    if (!ent.isDirectory()) {
      const info = { name: ent.name, size: s.size };
      if (/\.json$/i.test(ent.name)) info.shape = describeJsonFile(p);
      if (/model|catalog|models/i.test(ent.name) && /\.json$/i.test(ent.name)) info.models = collectModels(p);
      rootInfo.files.push(info);
    } else {
      rootInfo.entries.push({ name: ent.name, size: s.size });
    }
  }
  return rootInfo;
}
async function probePort(port) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1000);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, { signal: ctrl.signal });
    const text = await r.text();
    let kind = "other";
    if (/text\/html/i.test(r.headers.get("content-type") || "") || /<html/i.test(text)) kind = "html";
    else if (/json/i.test(r.headers.get("content-type") || "")) kind = "json";
    return { port, up: true, status: r.status, kind };
  } catch { return { port, up: false }; } finally { clearTimeout(t); }
}

const report = [];
for (const pf of PLATFORMS) {
  if (ONLY.length && !ONLY.includes(pf.id)) continue;
  const roots = pf.roots.map(scanRoot).filter(Boolean);
  const ports = [];
  for (const port of pf.ports) ports.push(await probePort(port));
  report.push({
    id: pf.id,
    name: pf.name,
    found: roots.some((r) => r.isDir) || ports.some((p) => p.up),
    roots,
    ports,
  });
}

if (OUT) {
  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(path.resolve(OUT), JSON.stringify({ generatedAt: new Date().toISOString(), platforms: report }, null, 2) + "\n", "utf8");
}
if (AS_JSON) {
  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), platforms: report }, null, 2));
} else {
  console.log(`客户端逆向探测（只读/脱敏）  平台 ${report.length} 个`);
  for (const p of report) {
    const foundRoots = p.roots.filter((r) => r.isDir).map((r) => r.path);
    const up = p.ports.filter((x) => x.up).map((x) => `:${x.port}(${x.kind})`);
    console.log(`\n[${p.id}] ${p.name} — ${p.found ? "本机已安装/运行" : "未发现"}`);
    if (foundRoots.length) console.log("  数据目录: " + foundRoots.join(" ; "));
    for (const r of p.roots.filter((x) => x.isDir)) {
      const files = r.files.map((f) => f.name + (f.shape?.type === "array" ? `[${f.shape.length}]` : f.shape?.keys ? `{${f.shape.keys.slice(0, 5).join(",")}…}` : "")).slice(0, 10);
      if (files.length) console.log("    " + path.basename(r.path) + "/: " + files.join(", "));
      const models = r.files.flatMap((f) => f.models || []);
      if (models.length) console.log("    发现模型候选: " + models.slice(0, 12).join(", ") + (models.length > 12 ? " …" : ""));
    }
    if (up.length) console.log("  运行端口: " + up.join(" "));
  }
  if (OUT) console.log(`\n已写出脱敏报告: ${path.resolve(OUT)}`);
}
