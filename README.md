# deepseek-mcp

把官方 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 headless CLI 接到支持 stdio 的 MCP 客户端。复用本地豆包 MCP 的传输与进程管理方式。项目独立运行，无需安装豆包或全局 dsh。

## 安装与自检

使用 Node.js 24.22.3 至 24.x，或 26.13.1 及以上版本。在项目目录执行以下命令。

```sh
npm ci --ignore-scripts
npm test
```

官方依赖锁定在 `@deepseek-ai/dsh@0.4.0-rc.2`，安装可能下载较大的平台组件。测试用真实 CLI 和本机回环模拟模型验证任务、会话续接与写入拒绝，不需要真实密钥。使用 `node src/server.mjs` 启动服务，等待客户端从标准输入发来 JSON-RPC 消息。不要把 npm 启动日志混入协议输出。

## 接入 Codex

在启动 Codex 的环境中安全设置 `DEEPSEEK_API_KEY`。密钥只通过环境变量传递，勿写入代码、提示词或配置文件。模型任务会将材料发送给 DeepSeek，可能产生费用。仅查询版本与帮助无需密钥。

以下是 [Codex MCP 配置](https://developers.openai.com/codex/mcp/) 示例，按实际安装位置调整路径。若 Node 版本管理器在后台进程中无法解析版本，将 `command` 改成受支持的 node.exe 绝对路径。把 `cwd` 设成允许处理的单个项目目录。

```toml
[mcp_servers.deepseek]
command = "node"
args = ["E:/chunyang/Project/deepseek-mcp/src/server.mjs"]
cwd = "E:/chunyang/Project/deepseek-mcp"
env_vars = ["DEEPSEEK_API_KEY"]
tool_timeout_sec = 180
```

重新加载客户端，先调用 `deepseek_cli_info` 和 `deepseek_cli_help`。确认版本和 headless 参数可用后，再用 `deepseek_run_task` 提交任务，例如 `{"prompt":"概括当前目录的项目结构，不修改文件。"}`。成功结果的 `output` 是最终回答，`session_id` 用于在相同目录续接。

## 工具

| 名称 | 参数 | 用途 |
| --- | --- | --- |
| `deepseek_run_task` | `prompt` | 启动任务 |
| `deepseek_resume_task` | `prompt`、`session_id` | 续接指定会话 |
| `deepseek_cli_info` | 无必填项 | 本地版本 |
| `deepseek_cli_help` | 无必填项 | headless 帮助 |
| `deepseek_summarize_text` | `text` | 摘要 |
| `deepseek_translate_text` | `text`、`target_language` | 翻译 |
| `deepseek_explain_code` | `text` | 解释代码 |
| `deepseek_review_code` | `text` | 代码审查 |

所有工具支持 `timeout_ms`，默认 120000，范围 1000 至 1800000。客户端超时需留足时间。任务与续接还接受 `cwd` 和 `permission_mode`。提示词含模板最多 262144 个 Unicode 码点，最多 1 MiB。每次调用最多接收 8 MiB CLI 标准输出，包含中间事件。

## 权限与限制

- 默认每次都显式选择 `read-only` 和 `--approval-policy ask`，续接也重新设置。服务不代批，headless 没有交互审批界面。需要人工授权时可能被拒绝或超时，不能在本服务中直接点击放行。
- 写入仅在服务启动环境显式设置 `DEEPSEEK_MCP_ALLOW_WRITE=1` 且任务请求 `permission_mode=workspace-write` 时开启。该模式允许沙箱内写入，普通写入可能直接执行。不要为不可信任务启用。禁止通过工具参数指定任意命令、选取无沙箱模式或附加目录授权。
- `DEEPSEEK_MCP_ROOT` 默认为服务启动目录。请求的 `cwd` 必须是根目录或其子目录，按物理路径校验。这个检查只约束启动位置。[Windows 沙箱](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sandbox/sandbox-local/README.md) 对读取的隔离有限。只读模式仍可读取文件和使用部分网络工具。文本模板要求仅分析输入，无法强制关闭所有工具。请在可信且不含敏感信息的环境中使用。
- 使用 Node 直接启动固定的官方 JS 入口，提示词通过 stdin 传递。Harness 的本地状态和会话保存在用户主目录下的 `.deepseek-mcp`，可能包含任务材料。妥善保护该目录，不要将其纳入版本库或可写工作区。
- 只返回最终回答、会话标识或受限错误状态。服务忽略 stderr 和中间推理，替换回答中原样出现的本次 API 密钥。不会自动清除材料中的其他敏感内容。
- [headless](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.md) 子工具失败时进程仍可能正常退出。服务同时检查工具事件、终态、会话 ID 和退出码。观察到权限拒绝时返回 `permission_blocked`，其他工具失败返回 `tool_failed`，不会将其报为成功。已执行的操作不会自动回滚。
- `missing_api_key` 表示服务未收到凭据，`write_disabled` 表示写入未开放，`invalid_cwd` 表示工作目录不可用或越界。遇到 `cli_failed` 可先检查依赖、Node 版本、凭据与会话目录。
- 调用串行执行，支持 `notifications/cancelled`。Windows 使用系统 taskkill 按本次 PID 尝试清理进程树。超时结果中的 `cleanup_confirmed: false` 表示无法确认完整清理。
