#!/usr/bin/env node
/**
 * 旧兼容入口（放在 legacy/ 保留旧命令习惯）：等价于根目录 install.mjs。
 *   node legacy/apply-template.mjs <目标项目目录> [--name "项目名"] [--port N] [--mode ...] [--start] [--dry-run]
 * 实际落地逻辑统一在根目录 ../install.mjs。
 */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const res = spawnSync(process.execPath, [path.join(__dirname, "..", "install.mjs"), ...args], { stdio: "inherit" });
process.exit(res.status === null ? 1 : res.status);
