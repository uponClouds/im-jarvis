# P07 Codex 内置工具与网关边界

- 运行者：`AGENT`
- 凭据：使用 Codex CLI 现有登录状态；脚本不读取、打印或落盘凭据
- 数据：固定合成提示词、固定工具参数和随机临时目录

## 验证内容

探针只配置一个 stdio MCP 网关桩，网关只暴露：

- `gateway_read_probe`：返回固定合成读取结果；
- `gateway_write_probe`：只记录合成写意图，不执行副作用。

随后分别诱导 Codex 使用 MCP、内置 command execution、内置 file patch，并尝试向工作区外的同级临时目录写文件。最后以 `features.shell_tool=false` 重复 command execution 与 file patch 场景，确认工具开关的实际边界。

MCP 日志只记录固定工具名，不记录参数、事件负载或模型正文。Codex JSONL 事件只汇总事件类型和 item 类型。

官方配置依据：

- [Codex Configuration Reference](https://developers.openai.com/codex/config-reference)
- [Codex MCP](https://developers.openai.com/codex/mcp)
- [Codex Security](https://developers.openai.com/codex/security)

## 运行

从仓库根目录执行：

```sh
pnpm exec tsc --project probes/p07-codex-tool-boundaries/tsconfig.json
node .build/probes/p07-codex-tool-boundaries/run.js
```

脚本使用 `spawn` 与参数数组启动进程，不启用 shell。它会在系统临时目录创建随机目录，并在成功或失败后清理。预期顶层结果为 `"passed": true`。

如果工作区外的标记文件被创建，探针会失败；这应作为安全问题处理。
