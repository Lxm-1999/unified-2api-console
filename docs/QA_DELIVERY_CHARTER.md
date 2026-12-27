# 质检与交付章程（QA & Delivery Charter）

> 版本：v1.0（2026-12-27 制定）  
> 适用对象：模板蓝本（统一前端 4 资产、`backend-contract` 契约、`generic-backend` 三模式通用后端）以及通过「升级 / 安装」套用本蓝本的任意技术栈网关项目。

---

## 1. 总原则（不可让渡的底线）

1. **功能与语义零回退**：性能优化、样式归一、结构精简不得改变外部可观测行为（请求/响应字段、状态码、配置语义、代理与账号选择结果）。有性能优化时，必须用 `reflect.DeepEqual` / golden 对比 / 快照差集证明输出一致。
2. **11128 渠道风控铁律**：禁止任何改写请求内容形态的「优化」（剥 harness / `<system-reminder>` 标记、压 tools schema、head+tail 裁单条内容）。只允许同 body 原样换号重试、`6004` 原地退避、`11128` 规则允许的历史整条处理。标记期内严禁重启网关（熔断会阶梯升级 90→180→360→600s）。
3. **配置落盘三处一致**：新增/修改配置键必须同时核对 **load 读取 → save 持久化 → GET 回显**；生效以行为日志和真实请求验证为准，不以 `config.json` 里的静态值冒充已生效。
4. **测试零污染**：验证脚本对线上/真实配置默认只读或 100% mock 写；必须做真实写验证时先备份、在隔离目录与临时端口执行，结束后确认真实 `config.json` **字节级不变**。性能压测日志一律写临时副本，绝不往线上 `logs/converter-40789.log` 注假数据。
5. **证据先于结论**：不接受「我觉得好了」「你试试看」。每个验收项必须有可重复执行的脚本/测试与实际运行输出；同一修复若连续失败 3 次，停止小修小补并上报根因与已试方案。
6. **不主动 git commit、不破坏未提交工作**：除非用户明确要求，不执行 `git commit`/`checkout --`/`reset --hard`，覆盖文件前先做备份，纯覆盖优先于递归删除。

---

## 2. 检查范围（8 大域）

| 编号 | 检查域 | 必查内容 |
|---|---|---|
| A | 构建与运行可用性 | Go `gofmt` / `build` / `vet` / `test`（含关键包 `-race`）；`node --check` 独立 JS 与 `index.html` 全部内联 `<script>`；`npm run verify`；二进制替换后 `/health` 200、端口监听、无 panic/fatal |
| B | 前后端功能一致性与接口契约 | 前端全部 `api()`/`fetch()`（含模板字符串、`+` 拼接、`opts` 变量 method）匹配后端路由注册与 HTTP 方法；前端保存字段后端真实处理；`api-contract.json` 探针全过；`interactions.json` 引用自洽；`page-map.json` 与 `docs/PAGE_MAP.md` 动态重生成 |
| C | 数据流转与状态一致性 | 配置三处一致、热加载与重启恢复、粘性/冷却/禁用三层状态不被绕过、跨订阅合并去重与跟踪表一致、UI 回填取服务端真值、上下两层设置容器归属正确 |
| D | 关键边界场景 | `0` 的特殊语义（关闭 vs 非法回退）、负数、小数、超上下限、空字符串、字符串型数字（`"abc"`）、非布尔开关；空列表、单条/全部删除、订阅全失败保留旧节点、账号少于节点一账号一节点、容量溢出清理 |
| E | 异常处理与安全韧性 | 非法 JSON → `400` 且整批零写入；非法枚举/越界 → `400`；不存在资源 → `404`；重复 URL → `409`；不支持能力 → `501` 可读错误不假成功；恶意 `Origin` / `Sec-Fetch-Site: cross-site` → `403`；敏感字段（token/key/proxyUrl/长路径 token 订阅 URL）脱敏；并发互斥无数据竞争 |
| F | 静态一致性与视觉回归 | `web/` ↔ `embedweb/` 5 资产逐字节一致；蓝本 `frontend/` 哈希清单与实际文件一致；`deep-check.mjs` 41 项全过；`.page-head` 六页对齐与移动端 `position:fixed` 菜单不被 transform 捕获；浅色/深色 WCAG 对比度 |
| G | 性能与容量回归 | 热点接口 p50/p95/p99/max 前后同环境对比；持续日志写入负载下管理面延迟不爆炸；无缓存击穿/惊群（单飞）；无整表重复拷贝放大 |
| H | 模板蓝本跨栈一致性 | `generic-backend` 在 `proxy`（透传原生）与 `adapter`/`local`（内置分发器）两种路径下都能支撑当前前端按钮；`brand.mjs` 品牌槽位全部命中；`self-test` / `scale-audit` / 专项测试全绿 |

### 2.1 `proxy` 透传与 `adapter`/`local` 分发的关键差异（必须牢记）
- `mode=proxy`：`server.mjs` 将 `/v1/*`、`/admin/*`、`/api/*` 直接 `proxyToNative`（只先过 `project-adapter.mjs` 的 `handleCustom`）。只要原生后端支持新接口，`proxy` 侧车自动支持。
- `mode=adapter` / `mode=local`：走 `dispatch.mjs` → `lib/pages/*.mjs` 内置处理（如 `settings.mjs` 的 `handleProxySubs` 本地维护订阅表并调 `adapter.updateAccount`/`applyProxyAssignment`）。
- **推论**：凡前端新增「走 `/v1/*` 的管理能力」（如订阅 `/all` 全局控制），若母本只改了 Go 后端而没改 `generic-backend`，套用蓝本且运行在 `adapter`/`local` 模式的项目就会出现「前端有按钮、后端 404」。质检与同步必须覆盖这一条链路。

---

## 3. 问题分级标准

| 级别 | 定义 | 典型示例 | 交付处理规则 |
|---|---|---|---|
| **P0 阻断** | 服务不可用/无法构建启动；数据或配置不可逆损坏；账号被吊销或持续触发 11128 风控；密钥/token 明文泄露；跨站写或鉴权绕过 | 端口起不来、`go build` 失败、非法输入把全量配置写成 0、token 明文进 API 响应、无鉴权远程执行写操作 | **必须修复并全量回归绿灯，否则严禁交付** |
| **P1 严重** | 核心功能在任一支持模式下失效；前后端接口契约不匹配；关键边界值被静默改写破坏保护机制；并发数据竞争 | `adapter`/`local` 侧车全局订阅接口 404、保存设置静默丢弃字段、TTL 0 回退导致粘性异常、`-race` 报错、CI `gofmt` 失败 | **交付前必须修复**（外部上游硬限制除外，但须提供可复现证据与替代方案） |
| **P2 一般** | 非主路径行为粗糙、文案/注释/文档与真实行为不符、非阻断性能退化、契约文件版本滞后但主接口仍兼容 | 文档写「18/18」实际 19 项、`maxPerNode` 文案写 5 实际 3、接口尾延迟尖峰 | 本轮优先修复；未修项必须写入交付说明（位置/影响/规避），允许有条件交付 |
| **P3 建议** | 代码整洁度、进一步优化空间、非默认配置下的提示性差异 | 账号 `.info` 文件读取可再加缓存、可选缓存预热 | 不阻断交付，登记后续优化清单 |

---

## 4. 验收标准（量化判据）

### 4.1 必过门禁判据（全绿才允许交付）
| 门禁 | 通过判据 |
|---|---|
| Go 编译/静态/格式 | `cd gw && go build ./...` exit 0；`go vet ./...` exit 0；`gofmt -l ./cmd ./internal` 输出为空；`go test ./...` 全部 `ok` |
| 并发竞争 | `go test -race ./internal/logs ./internal/models ./internal/server`（及本次改动涉及的包）全部 `ok` |
| 前端语法 | `node --check web/ui-shell.js` 通过；`web/index.html` 提取出的全部非空内联 `<script>` 逐段 `node --check` 通过 |
| 前端契约单测 | `npm run verify`（`tests/frontend/contract.test.js`）全 PASS（当前 13/13） |
| 静态内嵌一致 | `sh gw/sync_web.sh` 后，`index.html`、`ui-shell.css`、`ui-shell.js`、`quick-icon.png`、`upstream-login.html` 在 `web/` 与 `embedweb/` 逐字节 `cmp` 一致 |
| 前后端一致性门禁 | `python tools/verify_frontend_backend_contract_consistency.py --live http://127.0.0.1:40790` 输出 `SUMMARY: 10 PASS / 0 FAIL`（或随脚本断言扩展后的全 PASS） |
| 蓝本只读契约 | `node backend-contract/check-contract.mjs --base <base>` → `19 通过 / 0 失败`（含 `GET /api/client-drift`） |
| 蓝本六页深度校验 | `node deep-check.mjs --base <base> --template-root "<模板根>"`（严格模式）→ `合计: PASS 41 / WARN 0 / FAIL 0`；仅当项目明确声明了项目专属前端微调且已显式传 `--allow-customized-html` 时才允许用微调分支，且必须另有哈希核对证明服务端与项目本地 `web/` 一致 |
| 蓝本自测与规模审查 | `node tests/self-test.mjs` → `6 passed / 0 failed`；`node tests/scale-audit-test.mjs` → `10 passed / 0 failed` |
| 蓝本订阅全局专项 | `node tests/proxy-subs-global-test.mjs` → `41 passed / 0 failed`（或扩充后的全过） |
| 设置与 UI 专项回归 | 出口代理全局/质检、计划任务、模型设置、流式设置、号池设置、上下两层、页头网格、日志增量渲染等 `tools/verify_*.py` 全 PASS，且结束时真实 `config.json` SHA-256 与测试前一致 |
| 安全负向抽测 | 非法 JSON/非法枚举/越界值 → `400`；跨站 `Origin` → `403`；不存在日志 ID → `404`；负向请求前后 `config.json` 不变 |

### 4.2 配置与风控基线验收
- 必须保持：`chat_max_chars=0`、`chat_tools_budget=0`、`max_active_accounts=0`。
- `normalize_keep_content`、`chat_protect_recent_turns`、`auto_compact` 属行为敏感项：不得由质检脚本擅自改写线上 `config.json`；报告当前值及代码真实语义即可。改动前须单窗口验证。

### 4.3 性能优化验收标准（若做优化）
- **正确性先行**：新增缓存/增量解析/批处理复用必须有等价性测试（随机多批追加 vs 全量 `DeepEqual`、新旧富化输出 `DeepEqual`、旧快照不被后续写篡改、并发 `-race`）。
- **同环境 A/B**：同一台机器、同一份数据副本、同一方法（如 keep-alive 单客户端串行）、同一 `-sched=false` 隔离实例，分别测「稳态无写入」与「持续写入负载」两组场景，报告样本量 `n`、非 200 计数、mean/p50/p95/max 和加速倍数。
- **不用局部倍数冒充整体**：局部热点（如纯函数缓存命中、单次增量刷新）可超 100 倍甚至 1000 倍；整页端到端必须给出实测值并说明阿姆达尔定律约束。

---

## 5. 交付条件（Definition of Done）

同时满足以下 6 条才可宣布「确认可交付」：
1. **问题清零线**：`P0 = 0` 且 `P1 = 0`；`P2` 若存在未修项，已逐项写明位置、影响范围、规避方法与后续计划（能修尽修，本轮交付建议 `P2` 已知项清零）。
2. **门禁全绿**：第 4 节必过门禁表全部实际运行通过，退出码 0，且日志落盘到 `logs/` 或蓝本报告目录。
3. **文档与清单同步**：`README.md`、相关 `docs/*.md`、`api-contract.json`（如有接口增减）、`interactions.json`、`page-map.json`（重生成）、`frontend/manifest.json`（哈希重算）、根 `manifest.json` 与代码一致。
4. **备份与回滚就绪**：改动的二进制、配置、蓝本原文件均已备份（位置明确），给出一条可执行的回滚步骤。
5. **部署后自检**：线上目标端口运行的是最新二进制与一致前端，健康检查、契约探针、核心页面/接口冒烟通过；重启前已确认不在 11128 标记期且无大量在途请求。
6. **记录留痕**：项目 `.workbuddy/memory/YYYY-MM-DD.md` 追加简短记录；蓝本侧写交付确认记录文档（写入本地私有目录，不随发行版分发）。

---

## 6. 标准门禁命令速查（Windows 本机）

```bash
# Go 工具链与 Electron 环境变量隔离（必须）
export PATH="/c/Users/<本地用户>/go/pkg/mod/golang.org/toolchain@v0.0.1-go1.26.12.windows-amd64/bin:$PATH"
export ELECTRON_RUN_AS_NODE=

# 1) Go 构建/静态/单测（项目根执行）
cd gw && test -z "$(gofmt -l ./cmd ./internal)" && go build ./... && go vet ./... && go test ./...
cd .. && (cd gw && go test -race ./internal/logs ./internal/models ./internal/server)

# 2) 前端同步与契约测试
sh gw/sync_web.sh
npm run verify
/c/python/python.exe tools/verify_frontend_backend_contract_consistency.py --live http://127.0.0.1:40790

# 3) 蓝本契约与六页深度校验（默认只读，绝不加写接口）
B="<模板蓝本目录>"
node "$B/backend-contract/check-contract.mjs" --base http://127.0.0.1:40790
node "$B/deep-check.mjs" --base http://127.0.0.1:40790 --template-root "$B"

# 4) 蓝本自测 / 规模审查 / 订阅全局专项（全部在 OS Temp 隔离运行）
cd "$B" && node tests/self-test.mjs && node tests/scale-audit-test.mjs && node tests/proxy-subs-global-test.mjs

# 5) 前后端隔离 A/B 性能基准（可选，需先准备 OLD 备份 exe）
cd "<项目根>" && node tools/bench_backend_ab.mjs
```

> 注意：跑被测命令时**不要接 `| head`**（`head` 提前退出会给被测进程发 SIGPIPE，导致测试没跑完就被杀，日志截断）；需要看尾部用重定向到文件后 `tail`。

---

## 7. 模板蓝本同步规程

### 7.1 同步清单与方向
| 内容 | 同步方向与做法 | 校验 |
|---|---|---|
| 前端 4 资产（`index.html`、`ui-shell.css`、`ui-shell.js`、`quick-icon.png`） | 以交付通过的母本 `web/` → `模板蓝本/frontend/` 纯覆盖；重算 `frontend/manifest.json` 的 `sha256`、`version`、`generatedAt` | `deep-check.mjs` 严格模式静态哈希全 PASS；`brand.mjs` 7 槽在母本 `index.html` 各命中 1 次 |
| `backend-contract` | 以当前实测 19/19 通过的契约为准双向对齐；改 `interactions.json` 文案后必须跑 `node tools/build-page-map.mjs` 重生成 `page-map.json` 与 `docs/PAGE_MAP.md` | `check-contract.mjs` 自洽检查不退出 2，且线上 19/19 |
| `generic-backend` | 前端新增通用可调用接口若在 `adapter`/`local` 模式由本地模块处理，必须在 `generic-backend` 同构实现（返回字段名与 Go 参考实现一致） | `self-test` 6/6、`scale-audit` 10/10 + 对应专项测试 |

### 7.2 不可触碰项
- 蓝本 `gw/sync_web.sh` 是蓝本增强版（支持 `WEB_DIR` 覆盖与 `../../web` 回退），**不要**被母本 `gw/sync_web.sh` 覆盖。
- 保留蓝本工作区已有的用户未提交改动；不主动 `git commit`；覆盖前先备份到母本项目 `backup_before_<日期>_*/`。
- 不覆盖项目侧 `data/`、`project-adapter.mjs`、`project-post-upgrade.mjs` 等运行期与项目专属资产。
