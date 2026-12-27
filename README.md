# 反向代理 / 2API 控制台蓝本

六页控制台前端 + 零依赖 Node.js 通用后端，适配任意技术栈的网关项目。

## 架构与升级模型

1. **前端基线强制统一**：以 `frontend/` 资产为唯一基线强制覆盖目标项目前端，统一布局、组件与交互框架；项目差异化需求通过 `postUpgrade` 幂等脚本实施框架内原位适配。
2. **后端通用能力归并**：统一复用零依赖三模式通用后端 `generic-backend/`（`local` / `proxy` / `adapter`）及 78 项契约端点（附 19 项只读探针校验），覆盖范围限于通用模块，不改动原项目后端源码。
3. **差异化数据桥接补齐**：通过目标项目 `project-adapter.mjs`（升级过程保留）桥接原后端真实接口与数据源，补齐非通用数据模型，严禁使用 Mock 数据。
4. **项目级逐模块适配调试**：按原项目业务结构沿「总览 → 号池 → 日志 → 模型 → 网关 → 设置」顺序逐模块实施适配，专属配置归入下层 `#projectSettingsMount`，通过交付前缺陷审查及二次覆盖回归测试后交付。

## 快速开始（AI 一键自动升级 / 调试）

Node.js ≥ 18，零第三方依赖。两种方式任选：

### 方式 A：在目标项目的 AI 对话里拖入本仓库（推荐，全程自动）

1. 用 `git clone` 下载本仓库，或下载 ZIP 解压为文件夹。
2. 打开**目标项目**的 AI 对话窗口（WorkBuddy / Codex 等识别 `AGENTS.md` 的工具），把本仓库文件夹拖进对话框。
3. 输入 **`升级`** 后发送（或仅引入文件夹引用、不附文本指令直接发送）。AI 会按本仓库 `AGENTS.md` 与 `docs/AUTONOMOUS_UPGRADE_PLAYBOOK.md` 自主完成上述四步直到交付，无需补充描述。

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
