import fs from "node:fs";
import path from "node:path";

// JSON / JSONL 文件存储（零依赖）：所有数据落在 <dataDir>/ 下。
// 写操作串行队列 + 原子替换，避免并发请求互相覆盖或读到半文件。
export class Store {
  constructor(dataDir) {
    this.dir = dataDir;
    fs.mkdirSync(this.dir, { recursive: true });
    this._queues = new Map();
    this._linesCache = new Map(); // name -> { parsed, value }（仅由本实例写操作精确失效，进程内单写者前提下零脏读）
  }

  file(name) {
    return path.join(this.dir, name);
  }

  exists(name) {
    return fs.existsSync(this.file(name));
  }

  mtimeMs(name) {
    try { return fs.statSync(this.file(name)).mtimeMs; } catch { return 0; }
  }

  readJSON(name, fallback) {
    try {
      const raw = fs.readFileSync(this.file(name), "utf8");
      if (!raw.trim()) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  _atomicWrite(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, text, "utf8");
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      // Windows 杀软/占用偶发 EPERM/EEXIST：重试一次后直接覆盖写
      try {
        fs.renameSync(tmp, file);
      } catch {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        fs.writeFileSync(file, text, "utf8");
      }
    }
  }

  writeJSON(name, value) {
    const text = JSON.stringify(value, null, 2) + "\n";
    this._linesCache.delete(name);
    try {
      this._atomicWrite(this.file(name), text);
    } catch {
      fs.writeFileSync(this.file(name), text, "utf8");
    }
  }

  // 串行 read-modify-write：同一文件内的更新按调用顺序生效，杜绝并发丢更新
  updateJSON(name, fallback, updater) {
    const prev = this._queues.get(name) || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      const cur = this.readJSON(name, fallback);
      const val = await updater(cur);
      const finalVal = val === undefined ? cur : val;
      this.writeJSON(name, finalVal);
      return finalVal;
    });
    this._queues.set(name, next);
    return next;
  }

  appendLine(name, obj) {
    this._linesCache.delete(name);
    const file = this.file(name);
    try {
      // 日志滚动保护：单文件超过 32MB 时保留尾部约 8MB，防止几十个项目长跑数月无限涨盘
      const st = fs.statSync(file);
      if (st.size > 32 * 1024 * 1024) {
        const fd = fs.openSync(file, "r");
        try {
          const keep = 8 * 1024 * 1024;
          const buf = Buffer.alloc(keep);
          fs.readSync(fd, buf, 0, keep, st.size - keep);
          const text = buf.toString("utf8");
          const nl = text.indexOf("\n");
          this._atomicWrite(file, nl >= 0 ? text.slice(nl + 1) : text);
        } finally { fs.closeSync(fd); }
      }
    } catch { /* 文件不存在时直接追加 */ }
    fs.appendFileSync(file, JSON.stringify(obj) + "\n", "utf8");
  }

  /** 解析 JSONL 并按实例内写操作缓存解析结果（避免每次请求/每次密钥统计都同步 parse 十几 MB 文本）。 */
  readJSONLinesCached(name, maxBytes = 16 * 1024 * 1024) {
    const c = this._linesCache.get(name);
    if (c) return c.parsed;
    const parsed = this.readLines(name, maxBytes).map((s) => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);
    this._linesCache.set(name, { parsed });
    return parsed;
  }

  readLines(name, maxBytes = 8 * 1024 * 1024) {
    const p = this.file(name);
    if (!fs.existsSync(p)) return [];
    try {
      const stat = fs.statSync(p);
      const start = Math.max(0, stat.size - maxBytes);
      const fd = fs.openSync(p, "r");
      const buf = Buffer.alloc(stat.size - start);
      try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
      let text = buf.toString("utf8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl >= 0) text = text.slice(nl + 1);
      }
      return text.split(/\r?\n/).filter((l) => l.trim());
    } catch {
      return [];
    }
  }

  truncate(name) {
    this._linesCache.delete(name);
    this._atomicWrite(this.file(name), "");
  }
}
