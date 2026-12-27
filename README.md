# 统一反代 / 2API 控制台蓝本

六页控制台前端 + 零依赖 Node.js 通用后端，适配任意技术栈的网关项目。

## 核心模式（与本地完整蓝本同一套规则）

1. **前端强制统一**：以 `frontend/` 为唯一前端基底强制覆盖目标项目，布局/组件/交互体系统一；项目差异只做框架内原位适配并写入 `postUpgrade` 脚本，下次覆盖自动恢复。
2. **后端能统一的统一**：通用能力直接复用零依赖三模式通用后端 `generic-backend/`（`local` / `proxy` / `adapter`）与 78 端点契约（19 项只读探针校验），不改写原项目后端语言与源码。
3. **再补其他数据**：原项目特有接口/数据在目标项目 `project-adapter.mjs`（升级永不覆盖）里桥接原后端真实接口补齐，不写假数据。
4. **按照各自项目调试**：AI 按原项目业务从总览 → 号池 → 日志 → 模型 → 网关 → 设置逐页调试打磨，原项目专属设置放入设置页下层 `#projectSettingsMount`，通过挑毛病审查与二次升级回归后交付。

## 快速开始（AI 一键自动升级 / 调试）

Node.js ≥ 18，零第三方依赖。两种方式任选：

### 方式 A：在目标项目的 AI 对话里拖入本仓库（推荐，全程自动）

1. 用 `git clone` 下载本仓库，或下载 ZIP 解压为文件夹。
2. 打开**目标项目**的 AI 对话窗口（WorkBuddy / Codex 等识别 `AGENTS.md` 的工具），把本仓库文件夹拖进对话框。
3. 输入 **`升级`**（或只拖入文件夹不打字）发送。AI 会按本仓库 `AGENTS.md` 与 `docs/AUTONOMOUS_UPGRADE_PLAYBOOK.md` 自主完成上述四步直到交付，无需补充描述。

### 方式 B：命令行落地（再由 AI 或自行调试）

```bash
git clone https://github.com/Lxm-1999/unified-2api-console.git
cd unified-2api-console
# 安装新控制台到目标项目（自动备份原前端并强覆盖）
node install.mjs "<目标项目目录>" [--name X] [--port N] [--mode local|proxy|adapter] [--start]
# 已有项目升级覆盖
node upgrade.mjs "<目标项目目录>"
```
Windows 也可将目标项目文件夹拖到 `一键安装.cmd` / `一键升级.cmd` 上。

## 批量升级

```bash
node unify.mjs scan  --root "<项目上级目录>"
node unify.mjs apply --root "<项目上级目录>" --concurrency 3
node unify.mjs verify --root "<项目上级目录>"
```

## 自检

```bash
npm test
node backend-contract/check-contract.mjs --base http://127.0.0.1:<端口>
node deep-check.mjs --base http://127.0.0.1:<端口> --template-root "<本仓库目录>" --project-name "<品牌名>"
```

## 目录

```
├─ install.mjs / upgrade.mjs / unify.mjs / deep-check.mjs / brand.mjs
├─ frontend/            统一前端 4 资产
├─ backend-contract/    api-contract.json、interactions.json、page-map.json、check-contract.mjs
├─ generic-backend/     零依赖三模式后端（server.mjs、lib/、内置适配器）
├─ docs/                交接、适配规格、覆盖清单、页面映射、升级与质检章程
├─ tools/               page-map 生成器、客户端探测
├─ tests/               自测、规模/故障注入、订阅全局专项
└─ legacy/              旧入口兼容
```

## 文档

- `docs/HANDOVER.md` — 交接与适配入门
- `docs/ADAPTER_SPEC.md` — 适配层规格
- `docs/COVERAGE.md` — 交互覆盖清单
- `docs/PAGE_MAP.md` — 六页接口映射
- `docs/AUTONOMOUS_UPGRADE_PLAYBOOK.md` — 一体化升级执行章程
- `docs/QA_DELIVERY_CHARTER.md` — 质检与交付章程

## 许可证

MIT，见 [LICENSE](LICENSE)。
