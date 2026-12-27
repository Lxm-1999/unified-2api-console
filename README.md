# 统一反代 / 2API 控制台蓝本

六页控制台前端 + 零依赖 Node.js 通用后端，适配任意技术栈的网关项目。

## 特性

- 六页控制台：总览 / 号池 / 日志 / 模型 / 网关 / 设置
- 三模式通用后端：`local` / `proxy` / `adapter`，不改动原项目技术栈
- 78 端点契约 + 19 项只读校验 + 六页深度验收
- 前端强覆盖；项目差异独立存放于 `project-adapter.mjs` 与 `postUpgrade` 脚本

## 快速开始

Node.js ≥ 18，零第三方依赖。

```bash
git clone https://github.com/Lxm-1999/unified-2api-console.git
cd unified-2api-console
node install.mjs "<目标项目目录>" [--name X] [--port N] [--mode local|proxy|adapter] [--start]
```

升级已有项目：`node upgrade.mjs "<目标项目目录>"`。Windows 可将目标文件夹拖到 `一键安装.cmd` / `一键升级.cmd`。在目标项目的 AI 对话中拖入本仓库并发「升级」也可自动完成。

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
