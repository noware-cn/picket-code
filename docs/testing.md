# 测试体系与发布门禁

> 目标：每次发布（`v*` tag）自动跑完所有能自动化的检查，产出一份人与机器都能读的报告；自动化到不了的地方，给出固定的人工验收清单。
>
> 适用对象：picket-code（VS Code fork，`vscode/` 树）+ `platform/agentHost/node/icode/` 适配层。
>
> 配套文档：谁能在什么情况下合并、发布由谁签字、AI 的能力边界见 [branching.md](branching.md)；每次发布要勾的人工验收项见 [release-checklist.md](release-checklist.md)。

## 1. GitHub Actions 能测到什么程度

| 层 | 被测对象 | 需要什么 | 能跑在 GH Actions | 单次耗时（实测/估算） |
|---|---|---|---|---|
| L1 单元 | 纯函数、reducer、映射、配置解析（现有 74 个 iCode 用例 + changeset 332 个） | `out/`（transpile 即可），无显示 | ✅ 完全 | 2–4 min（含 build scripts） |
| L2 进程集成 | **真实 `icode acp` 协议边界**：我们的 `createIcodeTransport`/`IcodeAcpClient` 与一个**假 ACP CLI**（真进程、真 stdio、真 NDJSON） | 同上 + Node | ✅ 完全 | 1–2 min |
| L3 宿主端到端 | 真实 agent host 进程（`agentHostServerMain.js`）+ 真实 provider + 假 ACP CLI，**AHP over WebSocket**：建会话、发消息、收到 `ChatDelta`/工具调用、恢复、审批、取消 | 同上 + `ws` | ✅ 完全（不需要 Electron/X） | 8 个用例 ~13s + 复用 build 缓存 |
| L4 UI 冒烟 | 真实 Electron 窗口 + Agents Window + 聊天面板：文本渲染、diff 视图、ask_user 表单、审批横幅、重启后历史回填 | 完整编译（gulp 全套 + 扩展）+ Electron 二进制 + **Xvfb** | ✅ 可以做，代价 ~35–45 min | 见 §4.3 |
| L4+ WSL 远程窗口 | 真实远程窗口（`picket-wsl+<发行版>`）+ **真实服务器载荷**，`wsl.exe` 边界由替身承担：`build/wsl/acceptance.sh --all`（remote / tunnel / ui / lifecycle / icode / conflict / takeover / legacy-uri 八阶段 + 扩展单测） | 同上 + `xvfb-run` + 公开仓库的载荷（`PICKET_SERVER_VERSION`，匿名 HTTPS 下载）+ 带空格与中文的验收目录 | ✅ 完全（`tests-ui.yml` 的 `wsl-acceptance` job） | 10–15 min（另加 ~10 min 准备） |
| L5 打包产物 | 安装包启动、asar 布局、无 Copilot 残留、真实窗口在 Xvfb 下启动 | 打包产物 | ✅ 已存在（`verify-release.yml`） | 8–15 min |
| L6 真实模型质量 | iCode 回复内容是否合理、真实模型调用、Windows 真机 `.cmd` 启动 | 真模型、真 Windows | ❌ 不能自动化（无凭据、非确定性、成本不可控） | 人工 |

**结论**：除了「模型回答质量」「Windows 真机」「真实凭据路径」三类，其余全部可以在 Actions 里自动跑。UI 层也能自动跑，只是贵——放在 tag 触发的发布流水线里，不放在每次 push。

## 2. 测试分层与用例清单

### L1 单元（已在库，纳入门禁）

`vscode/src/vs/platform/agentHost/test/node/icode/` 七个文件：
`icodeAcpClient`(19)、`icodeLaunchConfig`(13)、`icodeAgent`(21)、`icodeMapEvents`(10)、`icodeHistory`(4)、`icodeProviderData`(3)、`icodeInputRequests`(4)。

加 `agentHostChangeset*` 三套（146/115/71）与 `chatContributions`(146)、`chatService`(257)。

### L2 进程集成：假 ACP CLI（新增）

**假数据规格** —— `vscode/test/fixtures/fake-icode-acp.mjs`（零依赖 Node 脚本，通过 `PICKET_ICODE_BIN` 注入）：

- 命令行契约：`fake-icode-acp.mjs acp --approval <mode> -a <agent>`；不匹配时退出码 2（防止我们改了参数而测试静默通过）。
- 场景由 `FAKE_ICODE_SCENARIO` 选择，未知值 → 退出码 3。场景表：

| 场景 | 行为 | 用于断言 |
|---|---|---|
| `text` | `session/new` 回 2 个模型；`session/prompt` 期间发 `session/update`（agent_message_chunk ×3、`tool_call` → `tool_call_update` in_progress → completed、`plan`、`usage_update`），最后回 `stopReason: end_turn` | 文本聚合、工具调用三条信号、plan/usage 映射 |
| `ask` | 先发 `_chrys/request_input`（1 题 2 选项），等客户端回答后继续输出文本 | ask_user 往返、答案形状 `{answers:[{values,note}],cancelled}` |
| `permission` | 发 `session/request_permission`（`allow`/`reject`），allow 后发工具结果 | 审批往返、`pending_confirmation` 映射 |
| `cancel` | 收到 `session/cancel` 后回 `stopReason: cancelled` | 打断不被当成错误 |
| `slow` | 每 200ms 一条 chunk，共 50 条 | 流式不丢、背压 |
| `restore` | `session/load` 回放 3 条历史 update 后回 result | 历史回填顺序 |
| `restore-user` | 同 `restore`，但在回放前先发一条 `user_message_chunk` | provider 历史能拼出完整回合（L3 恢复用例） |
| `restore-fail` | `session/load` 回 JSON-RPC error `-32000` | 恢复失败降级（丢弃种子、下次重建） |
| `crash` | prompt 中途 `process.exit(1)`（不写 result） | turn 以错误结束、不挂起、`_activePrompts` 释放 |
| `garbage` | 先打印一行非 JSON、再打印一行 5MB 超长 JSON | 解析健壮、`MAX_LINE_LENGTH` 守卫 |
| `hang` | 收到 prompt 后什么都不做 | 我们的超时/取消路径（配合 `session/cancel`） |

**用例（新增 `icodeAcpProcess.test.ts`）**：spawn 真进程 → 断言 id 分配、`session/cancel` 后 `stopReason`、进程被杀后 pending 请求全部 reject、stderr 进日志、`crash` 后 `exited=true` 且后续请求立即失败。

### L3 宿主端到端：AHP over WebSocket（已实现）

`vscode/src/vs/platform/agentHost/test/node/icode/icodeAgentHostE2E.test.ts`（`npm run test-node` / `run-unit-junit.mjs` 直跑，**8 个用例**，无需 Electron/X；Windows 上整层 `skip` 并打印原因——假 CLI 是直接 spawn 的 `.mjs`，不是 Windows 真实的 `.cmd` 启动路径）：

- **驱动方式**：`before each` spawn `node out/vs/platform/agentHost/node/agentHostServerMain.js --port 0 --without-connection-token --quiet --user-data-dir <tmp>`，env 带 `PICKET_ICODE_BIN=<fake>`、`PICKET_ICODE_AGENT_ENABLED=1`、`FAKE_ICODE_SCENARIO=<按用例>`，从 stdout 读 `READY:<port>` 后连一个手写的 `ws` AHP 客户端（`TestProtocolClient` 会拖进 Electron 依赖，故不用）。场景是子进程启动时读的，所以每个用例起一个 host（~1s）。收尾先关 stdin 让 host 优雅退出，再 `kill(-pid)` 收掉进程组，并断言子进程确实消失。
- **断言对象全是 AHP 报文**：`action` 通知里的 `root/agentsChanged`、`session/ready`、`chat/turnStarted|delta|responsePart|toolCallStart|toolCallReady|toolCallComplete|turnComplete|turnCancelled|error|inputRequested`，以及 `subscribe` 回来的会话/聊天快照。权限、ask_user、取消都是客户端动作：`chat/toolCallConfirmed`、`chat/inputCompleted`、`chat/turnCancelled`（AHP 没有 `respondToPermissionRequest` 这类 RPC）。

8 个用例：

1. `--port 0` 启动后 root 快照的 `agents` 含 `provider: 'icode'`，有默认模型；
2. 首个 `session/new` 后 `root/agentsChanged` 带出假服务器上报的两个模型（`fake-model-a/b`）；
3. **一轮对话**：文本 chunk → 1 个 `chat/responsePart` + 3 个 `chat/delta`（`fake-fake-fake-`），工具调用 `chat/toolCallStart`（`tc-1`/`shell`）→ `chat/toolCallReady`（`confirmed: not-needed`）→ `chat/toolCallComplete`（`success: true`），最后 `chat/turnComplete`，快照里 1 个 `complete` 回合、无 `activeTurn`；
4. **审批**：`permission` 场景 → `chat/toolCallReady`（无 `confirmed`、有 `confirmationTitle`）→ 客户端发 `chat/toolCallConfirmed(approved)` → `chat/toolCallComplete(success)`；
5. **ask_user**：`ask` 场景 → `chat/inputRequested`（`req-1`、问题 id `req-1:0`、选项 `A/B`）→ 客户端发 `chat/inputCompleted` → 回合继续并 `chat/turnComplete`；
6. **取消**：`cancel` 场景 → 出现首个 chunk 后发 `chat/turnCancelled` → `chat/turnCancelled`，500ms 内不再有 `turnComplete`/`error`，快照里 `activeTurn` 消失、回合为 `cancelled`；
7. **恢复**：临时目录同时作为 `--user-data-dir` 与工作目录，跑一轮后重启 host，仅凭会话 URI `subscribe` 就能恢复；`provider: 'icode'`、`defaultChat` 不变，假 CLI 在**持久化的 cwd** 里被重新拉起并收到 `session/load`（`FAKE_ICODE_CWD_FILE` 作证），聊天快照回放出 `restore-user` 场景的历史（用户消息 + 文本 + `tc-history` 工具调用）；
8. **崩溃**：`crash` 场景 → `chat/error`（`errorType: sendFailed|icodeExited`）结束回合，host 仍在（`listSessions` 照常回答），下一轮重新拉起 CLI 再流式输出 `partial` 后同样报错。

### L4 UI 冒烟（新增 `test/smoke/src/areas/agentsWindow/icode.test.ts`）

用 `setupAgentHostSuite` + `extraEnv: { PICKET_ICODE_BIN: <fake> }`，关掉真实 iCode：

| 用例 | 断言 |
|---|---|
| 会话类型出现 | 选 `iCode` 后 `waitForActiveSessionView()` |
| 一轮对话渲染 | `waitForAssistantText(<脚本文本>)` |
| per-turn diff | 假服务器在本会话目录里写文件（场景 `diff`），响应下方出现文件名 + 点开有红绿 |
| ask_user 表单 | 出现表单、选第一项、回合继续 |
| 审批横幅 | 出现审批横幅（`Allow Once` / `Allow in this Session`）、点允许后回合结束；工具输出按 `HiddenAfterComplete` 不进转录 |
| 重启后历史回填 | 关窗重开同会话 → 历史文本仍在 |

> 前提：假 ACP CLI 需要真实改动工作区（`diff` 场景写文件），且会话工作目录必须由 workspace pill 指定为临时 git 仓库——该步骤本身就是被测行为。
>
> 前提二：运行 L4 的环境必须有 git 身份（`user.name` / `user.email`）。turn 的变更列表来自 agent host 的 checkpoint，它是用 `git commit-tree` 写 tree 的；没有身份时这一步以 `fatal: empty ident name` 退出 128，checkpoint 静默失败，该轮就只剩「0 files changed」而看不到假 CLI 写的文件。`tests-ui.yml` 的 `ui` 作业因此在 checkout 后显式配置了一个身份。

### L5 打包产物（已存在，纳入报告）

`verify-release.yml` 的下载校验、product.json 断言、扩展扫描、Xvfb 真实启动。

### L6 人工验收清单（见 §5.3）

## 3. CI 编排

### 3.1 触发与门禁

| 工作流 | 触发 | 内容 | 阻断发布 |
|---|---|---|---|
| `tests.yml`（新） | `pull_request`、`push: main`、`workflow_call` | L1+L2+L3，ubuntu + windows 双平台（L1/L2 only，L3 只 ubuntu） | PR 必过 |
| `tests-ui.yml`（新） | `workflow_dispatch`、`schedule`（每日）、`workflow_call`、`pull_request`（仅当改动命中 `extensions/picket-remote-wsl/**`、`build/wsl/**`、`build/patches/67-*`、`test/wsl-harness/**`、`test/smoke/src/areas/wsl/**`、`test/automation/src/**`、`docs/wsl-verification.md`、`docs/uninstall-official-remote-wsl.md`、`docs/wsl-server-releases.md` 或本文件） | 编译 + L4 单个 shard（`ui` job，PR 上跳过）；`wsl-acceptance` job 跑 `build/wsl/acceptance.sh --all`（WSL 远程窗口全矩阵，见 L4+） | 发布前必须绿（两个 job 任一失败即 `tests-ui` 红）；WSL 相关 PR 的 `wsl-acceptance` 必过 |
| `release.yml`（改） | `v*` tag | 先 `workflow_call: tests.yml` + `tests-ui.yml`，再编译/打包/发布 | ✅ 任一失败即不发布 |
| `verify-release.yml`（已存在） | 发布完成后 | L5 | 不再改 |

### 3.1.1 GitHub 查询的 429 退避

Actions runner 共享出口 IP，`api.github.com` 与 `raw.githubusercontent.com` 在高负载时
对整片 runner 返回 `429`。这类红跑只值一次重跑，却会被当成"代码坏了"（2026-11-29 的
rc.13 就在 `Resolve versions`、`Resolve the upstream tag`、WSL acceptance 的 `Resolve tag`
三处各红一次，全部重跑即绿）。

所以三处工作流都不再直接 `curl` GitHub，而是走 `build/net-fetch.sh`：

- 重试 `408 / 429 / 5xx`，以及"配额耗尽"的 `403`（响应头 `x-ratelimit-remaining: 0` 或正文含 `rate limit`）；
- 重试 curl 的瞬时失败（`7/18/28/35/52/56`）；
- 指数退避 + 抖动，`Retry-After` 优先，单次上限 60 s，总尝试 8 次（`NET_FETCH_ATTEMPTS` 等环境变量可调）；
- `raw.githubusercontent.com` 同样会限流（rc.13 的 WSL acceptance 就是在这里连吃 6 次 429），
  所以上游 `.nvmrc` 的取法带备用源：先 GitHub raw，失败再取 jsDelivr 的同一文件
  （`cdn.jsdelivr.net/gh/microsoft/vscode@<tag>/.nvmrc`）；
- `404 / 401 / 普通 403` 首次即失败，不让真正的权限或路径错误被六次 sleep 掩盖。

`build/check-contract.sh` 会断言这三个工作流确实走包装脚本、且没有残留直连 GitHub 的
`curl`，并运行 `build/test/net-fetch.test.mjs`（用假 `curl` 覆盖 429/502/配额耗尽/404/403/Retry-After）。

### 3.2 缓存与耗时预算

- 复用上游 `restore-node-modules` 思路：`actions/cache` 以 `package-lock.json` 哈希为 key；L1–L3 只需 `npm ci` + `transpile-client`（~6 min 冷、~2 min 热）。
- L4 需要完整 `gulp` 编译 + Electron：单独 job，`timeout-minutes: 60`，产物缓存 `.build/electron`。
- 所有 job 显式 `timeout-minutes`（当前 `release.yml` 一个都没有）。

### 3.3 ubuntu 依赖

L1–L3：`libkrb5-dev libx11-dev libxkbfile-dev libsecret-1-dev libxext-dev libxrender-dev libxrandr-dev`（编译期）。
L4 追加：`xvfb libnss3 libxss1 libatk-bridge2.0-0 libgtk-3-0 libasound2t64 libgbm1 libxkbcommon0`，用 `xvfb-run -a`。
L4+（`wsl-acceptance`）不追加任何包：它沿用上面两行，装完后再自检一遍
（`xvfb-run` / `Xvfb` 可执行，`ldconfig -p` 里有 `libnss3.so`、`libgbm.so.1`、
`libgtk-3.so.0`、`libasound.so.2`、`libatk-1.0.so.0`、`libatk-bridge-2.0.so.0`、
`libxkbcommon.so.0`）确认 runner 镜像是能起窗口的那一版——包名在镜像之间会改名
（`libasound2` → `libasound2t64`），改名必须在 30 秒内红，而不是等到 10 分钟编译后
报 "cannot open display"。`libatk1.0-0` 由 `libatk-bridge2.0-0` / `libgtk-3-0`
依赖带入，不单独列。

## 4. 测试报告

每次运行产出三样东西：

1. **JUnit XML**（`test-results/*.xml`）——L1 用 `mocha-junit-reporter`（`test-node` 自身不产 junit，用直接调用 mocha 的包装脚本 `build/test/run-unit-junit.mjs`），L2/L3 复用同一包装，L4 由 smoke 自带的 `mocha-multi-reporters` 产出，L5 由现有脚本产出。
2. **`GITHUB_STEP_SUMMARY`**：`build/test/summarize.mjs` 汇总所有 xml → 一张表（层 / 用例数 / 通过 / 失败 / 耗时 / 失败用例名），失败用例直接列在 summary 里。
3. **Release 附件**：`release.yml` 把 `test-report/`（xml + markdown + 失败截图/trace）打包上传到 GitHub Release，命名 `test-report-<tag>.tar.gz`。

报告同时包含 **人工验收清单的状态**：`docs/release-checklist.md` 里的勾选项由发布人填写，结论写进 Release Notes 的「Verification」段。

### 4.1 报告样例（summary 渲染）

```
| 层 | 套件 | 用例 | 通过 | 失败 | 跳过 | 耗时 |
|---|---|---|---|---|---|---|
| L1 | icode (7) | 74 | 74 | 0 | 0 | 12s |
| L1 | changeset (4) | 478 | 478 | 0 | 0 | 41s |
| L2 | acp-process | 12 | 12 | 0 | 0 | 38s |
| L3 | host-e2e | 8 | 8 | 0 | 0 | 12s |
| L4 | agents-window ui | 6 | 6 | 0 | 0 | 21m |
```

## 5. 人工验收（无法自动化）

### 5.1 每次发布必做（发布人，10 分钟）

1. **真实模型往返**：装包 → Agents Window → 新会话（工作目录选 git 仓库）→ 发 `hello` → 回复出现。
2. **真实 diff**：让它改一个文件 → 响应下方出现可点开的 before/after。
3. **真实 ask_user**：`用 ask_user 问我要用哪个数据库再继续` → 表单出现、可选、回合继续。
4. **真实审批**：让它执行 `touch x.txt` → 审批横幅出现 → 允许 → 工具结果出现。
5. **重启恢复**：Ctrl+Q 重开 → 历史还在。
6. **失败可诊断**：故意把 `PICKET_ICODE_BIN` 指向不存在路径 → 面板给出明确错误而非静默失败。

### 5.2 平台矩阵（发布前）

| 平台 | 自动化覆盖 | 人工 |
|---|---|---|
| Linux x64 | L1–L5 全绿 | 上述 6 条 |
| Windows x64 | L1/L2 单测 + 打包产物启动冒烟 | `.cmd` 真实启动、审批、diff（历史欠账：`.cmd` 转义只到单测） |
| macOS | 未覆盖 | 等价于 5.1（v1 不发布 macOS 则跳过） |

### 5.3 记录方式

`docs/release-checklist.md` 每项 `- [ ]`，发布人在 PR/Release 里勾选；未勾项必须在 Release Notes 写明「未验证及原因」。

## 6. 与现有补丁的关系

- L2/L3/L4 都依赖 `PICKET_ICODE_BIN` 指向假 CLI —— 这是既有实现（`icodeLaunchConfig.ts:12`），**不需要新补丁**。
- 若需把 junit 报告接进 `test-node`，优先用外部包装脚本（`build/test/run-unit-junit.mjs`），不改 `test/unit/node/index.js`；确有必要时才追加 65 号补丁。
- 假 CLI 放 `vscode/test/fixtures/fake-icode-acp.mjs`，随 **63 号补丁**进入构建树（CI 从克隆树里取，不额外复制）；UI 冒烟用例与 page object 随 **65 号补丁**。两者都不修改上游运行时代码。

## 7. 已知限制

| 限制 | 影响 | 缓解 |
|---|---|---|
| 假 CLI 不验证 iCode 的真实字段演化 | iCode 改协议时测试仍绿 | 每次升级 iCode 版本跑一次真实 `scripts/test-icode-contract.sh`（用真 CLI 做 `session/new` + 一轮最小 prompt，无需模型质量断言） |
| L4 依赖 workspace pill 选文件夹 | 选错文件夹时 diff 用例失败 | 用例显式断言 pill 文本，失败信息直接指向 UI 回归 |
| Windows 无 UI 自动化 | `.cmd` 启动回归只能人工 | L1 覆盖转义字符串，人工清单强制勾选 |
