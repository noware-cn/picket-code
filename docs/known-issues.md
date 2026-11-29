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
