# 已知问题（日志实测）

记录来源：2026-11-29 在 Windows 客户端 `%APPDATA%\picket-code\logs\20261129T111500`（window1 = WSL 远端 IDE、window2 = Agents 窗口、window3 = “Open in Editor” 新开的窗口）与 WSL 侧 `~/.picket-code-server/data/logs/20261129T111516` 的实机日志。

## KI-1 proposed-API 白名单只剩我们自己的扩展

**现象**：window1 里四条

```
Extension 'ms-python.python|debugpy|pylance|vscode-python-envs' CANNOT USE these API proposals '...'
Error: Extension 'ms-python.python' CANNOT use API proposal: testObserver
```

`ms-python.python` 在 `activate` 阶段直接抛错，扩展降级运行（语法高亮/测试树缺失，解释器与调试仍可用）。
另有 `[ms-python.python]: editor/content is a proposed menu identifier`。

**原因**：`build/product.json` 的 `extensionEnabledApiProposals` 目前只列我们自己的 `picket-remote-wsl`，而上游同版本 `product.json` 有上百条白名单。任何需要提案的第三方扩展（python 全家桶最典型）都会降级。

**建议修法**：新增 `build/sync-proposals.mjs`，从同版本上游 `product.json` 拉取白名单并求差，构建期断言“我们的列表不落后于上游”，避免长期漂移。**本轮未改**（用户选择先记录）。

## KI-2 内置语言扩展被整体裁掉

**现象**：`[timonwong.shellcheck]: Unknown language in contributes.shellcheck.language. Provided value: shellscript`；python 相关扩展找不到 `python` 语法；`tsc -p src/tsconfig.json` 因缺 `theme-solarized-light` 等主题报 218 条错误（不影响发行产物）。

**原因**：`build/extensions-remove.list` 按设计移除了 `shellscript`、`yaml`、`xml`、`java`、`python`、`sql`、`docker`、`powershell`、`go`、`rust` 等 39 个内置语言/主题扩展，见 [extensions-minimal-set.md](extensions-minimal-set.md) 的决策原则第 5、6 条。

**影响面**：第三方语言扩展可以自带 grammar，但“依赖内置 grammar/language id”的扩展（shellcheck、jupyter 的 python 语法、部分 formatter）会降级。这是刻意裁剪的代价，不是缺陷。

**可选修法**：只把被广泛依赖的 `language-ids`（`shellscript`、`yaml`、`xml`）以极小的 `language-configuration` 目录恢复，约 +200 KB；其余保持移除。**本轮未改**（用户选择先记录）。

## KI-3 扩展安装 6 分钟后报 “Signature verification was not executed”

已修。客户端 `extensions.verifySignature` 默认值为 `true` 时，`remoteExtensionManagementService.installFromGallery()` 会显式传 `donotVerifySignature: false`，服务端据此强制校验签名；open-vsx 不提供 `.signature.p7s`，于是下载 6 分钟后失败（`ms-python.vscode-python-envs` 实测 11:15:38 开始、11:22:05 失败）。

修法：补丁 `70-picket-no-extension-signature-verification.patch` 把客户端默认值改为 `false`，首次随 **rc.12** 发行。服务端 `platform/extensionManagement/node/extensionManagementService.ts:342` 的兜底仍是 `verifySignature = isBoolean(value) ? value : true`——若将来出现不传该选项的客户端路径，仍会校验，留作观察项。

## KI-4 Agents 窗口的 GitHub 噪音

已修。补丁 `72-picket-quiet-github-sessions.patch`：本构建不带 GitHub 鉴权提供者，于是

| 位置 | 门控 |
|---|---|
| `MissionControlEnvironmentService.enabled` | 无 `github` 鉴权提供者时整体 inert（覆盖 `Mission Control host discovery failed` 与 `CloudSandboxApi.getSessions('github') failed`） |
| `TunnelAgentHostContribution._silentStatusCheck` | 无 `github` 鉴权提供者时直接返回（覆盖 `Discovery failed for trigger 'rediscover'`） |
| `GitHubFileSystemProvider.withContentClient` | 无 `github` 鉴权提供者时抛 `FileSystemProviderError(NoPermissions)`，不再落 `[SessionRepoFS] GitHub filesystem read failed` |

实测基线（rc.11，9 分钟内）：GitHub 相关告警 97 条（`SessionRepoFS` 64、`TunnelAgentHost` 6，其余为 CloudSandbox/Mission Control）。

**残留**：若 Agents 窗口里仍存在 GitHub 仓库会话（`github-remote-file://github/<owner>/<repo>/...`），`promptFilesLocator` 扫描 `.github/hooks`、`.github/agents` 时仍会以 `error` 级别记一条 `Failed to resolve files at location: ...`。根因是“会话来源”而非文件系统，需要单独决定是否禁用 GitHub 会话源。

## KI-5 从 Agent 窗口连 WSL：用的是微软的 CLI 与服务器，不是我们的载荷

**现象**（2026-11-30 01:33 实测）：Agent 窗口里打开 WSL 终端报
`Timed out waiting for agent host in 'Ubuntu' to print its WebSocket URL: exceeded the 60000ms output-idle budget`。

**根因链**：`wslRemoteAgentHostHelpers.composeAgentHostBootstrapScript` 走的是上游那套
"下载官方 CLI → 由 CLI 下载官方服务器" 的路径：

```
~/.vscode-server/cli/agent-host-stable.log
[01:33:31] info Downloading server 661626d0e72f97806550790a98fb87116c9db825
[01:34:50] ... Extension host agent started        ← 79 秒静默，宿主已在 01:34:31 放弃
```

两个独立问题：

1. **静默下载超时**：CLI 把下载进度写进自己的日志文件，stdout 只有一行 `Downloading server <commit>`，
   而 60 秒静默预算按"下载会报进度"的假设设定。已修（补丁 73：预算提到 5 分钟，并在超时文案里
   指明"正在下载"与 remedy；总上限仍是 10 分钟）。
2. **跑的不是我们的服务器**：这条链路下载的是微软 CDN 上的官方 CLI 和官方服务器
   （`661626d0…`，数据根 `~/.vscode-server`），既不使用 `~/.picket-code-server` 里的载荷，
   也不带我们的补丁（市场、遥测、提案白名单、签名校验都回到上游行为）。慢网下每次首连还要拉
   ~150 MB。**未修**。

**候选方案**（未定）：

- **A**：自建 CLI（Rust `cli/` 交叉编译）并让 `update_service` 指向 `download.noware.cn` 的
  `server-v<version>` 载荷，随客户端一起发。收益：一次改彻底，Agent 窗口的 WSL 会话也用我们的服务器；
  代价：新增一条 CLI 构建/发布链（含 CLI 自更新与签名策略）。
- **B**：打包时把 CLI 的服务器缓存目录（`cli/servers/<quality>-<commit>/server`）预置成我们的载荷。
  收益：无需构建 CLI；代价：依赖上游缓存布局，CLI 版本一变就失效，且版本校验可能拒绝非官方树。
- **C**：只做超时与文案（已在补丁 73 里），文档说明"该功能依赖微软 CDN"。代价最小，问题 2 保留。

**已知逃生口**：设置 `chat.wslRemoteAgentHostCommand` 可以完全跳过下载，改为执行一条能打印
`ws://127.0.0.1:PORT` 的命令。
