# WorkBuddy 实装前端蓝本

本目录是从 WorkBuddy 生产项目直接导出的**实际前端**（不是示例/占位）：`index.html` 内联完整未压缩 CSS/JS，另有 `ui-shell.css`、`ui-shell.js`、`quick-icon.png`。默认项目名 **WorkBuddy**，版本 v2.4.1（2026-12-27 交付前质检同步版）。

> 说明：WorkBuddy 的 `web/upstream-login.html` 是项目专属的上游授权登录页（模板变量由其后端渲染），不属于 4 个通用控制台资产；`install.mjs` 只复制 4 个通用文件，新项目的上游登录页按自身 OAuth 流程实现。

## 放置与访问路径

把本目录 4 个文件放到目标项目 Web 静态根目录（建议 URL 根路径 `/`），并让后端可访问：

- `/` → `index.html`
- `/ui-shell.css`
- `/ui-shell.js`
- `/quick-icon.png`

如果部署在子路径（例如 `/console/`），需要同步改写 `index.html` 里的 `/ui-shell.css`、`/ui-shell.js`、`/quick-icon.png` 以及 API 前缀（默认 `/v1/admin/*`、`/admin/api/*`、`/v1/usage`、`/v1/quota`）。

## 页面结构（WorkBuddy 现行实际）

六个页面统一使用直接子元素 `<div class="page-head">` 页头条（高 `56px`、底间距 `14px`、圆角 `14px`、`var(--panel)` 底、`1px var(--border)` 边；页面内容首块顶边统一 `y=158`），外框 `.workspace > .view-pane` 宽度与顶栏左右对齐：

| 路由 | 面板 id | 内容 |
|---|---|---|
| `#/overview` | `#pane-overview` | 总览（KPI 顶条彩色统一、额度/请求/Token/缓存/TTFT 维度与趋势；热连接加速卡已移除） |
| `#/pool`、`#/credentials` | `#pane-credentials` | 号池与凭证管理（添加账号、行内操作、批量操作、代理、分组等） |
| `#/logs` | `#pane-logs` | 请求日志（统计卡、筛选、搜索、详情、清空；keyed 增量渲染） |
| `#/models` | `#pane-models` | 模型目录（启停、批量、搜索；按官方客户端 `client_models` 清单对齐可见性） |
| `#/gateway`、`#/clientkeys` | `#pane-clientkeys` | 网关密钥、分组汇总、接入示例、在线测试 |
| `#/settings`、`#/routing` | `#pane-routing` | 设置页上下两层：通用设置（4 组）+ 专项设置（2 组） |

- 添加账号弹窗（`#addModal`）：统一使用原生 `.panel-hdr`（左标题副文案+右侧单个 ✕）/ `.modal-body` / `.modal-foot` 与单色 `.btn-solid`、`--cta-bg` 令牌；方式切换为单色分段控件（OAuth 授权 / Token 与 JSON / 本地导入），不使用渐变按钮、双退出按钮或装饰头像；本地导入工具栏左侧摘要、右侧紧凑「重新扫描」，列表行只显示可读的账号标题与状态说明（账号 ID 放悬停提示）。
- 主题三态：`localStorage.theme` 为 `system` / `light` / `dark`。
- 语言：**当前固定简体中文**（`ui-shell.js` 中 `lang()` 固定返回 `'zh'` 并移除顶栏语言切换按钮）；`index.html` 内 `tr(zh, en)` 双参数调用与 `EN_STATIC` 词典保留兼容。若新项目需双语切换，必须同时恢复 `ui-shell.js` 的切换按钮与词典切换逻辑，不能只改一处。
- 静态资产与缓存：Go 版静态资源支持 gzip 预压缩缓存 + ETag（`If-None-Match` → 304）+ `(mtime,size)` 内存缓存；服务端响应带 `X-Request-Id`。

## 设置页（上下两层实装形态）

设置页 `#/settings`（`#pane-routing`）统一为上下两层 `.wb-set-tier` 手风琴分组（展开态统一持久化在 `localStorage.wb_set_open_groups`）：

1. **上层通用设置** `<section class="wb-set-tier" id="wbSetTierCommon" data-wb-tier="common">` → 容器 `<div class="wb-set-groups" id="wbSetGroups">`（4 组，跨项目可复用）：
   - `#settingsProxySection`（`data-wb-group="proxy"`）：出口代理（跟随系统/手动配置、代理订阅管理；订阅弹窗含全部订阅公共按钮「分配账号/取消分配/检测/刷新/删除」与三个下拉「自动分配 / 节点支持(默认3) / 定时刷新(默认30分钟)」，按钮下方 `#proxySubTotalStats` 全部订阅节点/可用/不可用/跳过合计）。
   - `#wbSetGroupModel`（`data-wb-group="model"`）：模型与上下文 **4 项**——思考档位（`reasoningPolicy`，仅 passthrough/catalog）、上下文窗口策略（`contextPolicy`）、超大请求保留轮数（`autoCompactKeep`，8MB 超大请求兜底使用）、隐藏自动降级模型（`hideDegradedModels`）。网关自动压缩/阈值/固定窗口/MAX 开关已从面板移除（后端键保留兼容，不删配置字段）。
   - `#wbSetGroupStream`（`data-wb-group="stream"`）：流式与超时 3 项（`upstreamTtfbTimeout` 0–600s、`upstreamStallTimeout` 0–3600s、`sseHeartbeatSec` 0–300s，支持小数，显式 `0` 关闭，空值/负数/超界零写入并还原）。
   - `#wbSetGroupPool`（`data-wb-group="pool"`）：账号池与请求 7 项（含单请求最多尝试账号数 `maxRotateCount` 1–100 含首号、粘性 TTL `sessionAffinityTtlSeconds` 限 60–86400、联动置灰等）。
2. **下层专项设置** `<section class="wb-set-tier" id="wbSetTierProject" data-wb-tier="project">` → 容器 `<div class="wb-set-groups" id="projectSettingsMount">`（注意：`projectSettingsMount` 本身即 `.wb-set-groups` 容器；2 组，仅 WorkBuddy 国内版适用）：
   - `#settingsDriftSection`（`data-wb-group="drift"`）：**客户端契约**（排在专项设置第一组，`/api/client-drift*`；顶栏版本胶囊左侧显示契约状态胶囊，点击跳到本组）。
   - `#wbSetGroupSchedule`（`data-wb-group="schedule"`）：签到与积分 · 计划任务（6 类任务各默认 6 个时点覆盖 24 小时、抖动、立即执行、真实 `OutcomeSummary` 状态汇总）。
3. 自动保存调用 `POST /v1/admin/settings`（局部 patch），失败自动回滚界面到服务端真实值；新账号独立代理与订阅分配由后端真实写入并记录跟踪表。
4. 套用到新项目时：通用层按新项目真实能力裁剪；项目专属差异放到下层 `#projectSettingsMount`（详见 `SETTINGS_EXTENSION.md`），不要保留项目未接线的假开关。

详细扩展方式见 `SETTINGS_EXTENSION.md`。

## 项目名 / 图标 / 文案适配

- 前端品牌默认是 `WorkBuddy`；`brand.mjs` 的 `brandIndexHtml(html, name)` 统一替换 `<title>`、`#topbarTitle`、`name:'WorkBuddy'`、`tr("WorkBuddy", ...)`、`EN_STATIC` 词条与图标 alt（7 个槽位在当前 `index.html` 全部存在且各命中 1 次）。
- 页面内仍有多处 "WorkBuddy" 业务文案（如添加账号弹窗、本地导入、积分分组说明等），套用后必须按新项目实际名称/业务逐处核对改写。
- `quick-icon.png` 可替换为目标项目图标（保持正方形 PNG，路径仍为 `/quick-icon.png`）。

## 后端契约

详见 `../backend-contract/README.md`、`api-contract.json`（`contractVersion` `1.1.0`）、`interactions.json`、`check-contract.mjs`。前端所有按钮都会调用真实接口；目标后端需提供同路径、同方法、同字段接口（或前置薄适配层转换），无数据的字段返回 `[]` / `null` / `0` / `""`，不要缺路由。

- 只读契约校验（19 项探针，含 `GET /api/client-drift`）：`node ../backend-contract/check-contract.mjs --base http://127.0.0.1:<端口>`，需 **19/19 通过**。
- 六页深度只读校验（41 项，严格模式核对静态资产哈希与统计口径一致性）：`node ../deep-check.mjs --base http://127.0.0.1:<端口> --template-root "<模板根>"`，需 **PASS 41 / WARN 0 / FAIL 0**。
