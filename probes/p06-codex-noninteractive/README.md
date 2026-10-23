# P06 Codex 非交互与结构化输出

- 运行者：`AGENT`
- 凭据：使用 Codex CLI 现有登录状态；脚本不读取、打印或落盘凭据
- 数据：仅使用固定合成提示词、固定 JSON Schema 与临时目录

## 验证内容

同一个结构化任务分别通过 `codex exec` 和 `codex app-server` 执行，验证：

1. 最终输出符合固定 JSON Schema；
2. 事件流只汇总事件名称和计数，不保存事件负载或模型正文；
3. `codex exec` 的成功、失败和超时能由退出码/信号区分；
4. `codex app-server` 能拒绝工具审批，且被拒绝的文件没有创建；
5. `codex app-server` 的运行中 turn 能被取消并进入 `interrupted`。

`codex exec` 适合有界的一次性作业；`codex app-server` 适合需要流式事件、审批和取消控制的长期宿主进程。接口选择依据为 OpenAI 官方的 [Codex as a platform](https://developers.openai.com/blog/codex-as-a-platform) 和 [Codex App Server](https://developers.openai.com/codex/app-server) 文档。

## 运行

从仓库根目录执行：

```sh
pnpm exec tsc --project probes/p06-codex-noninteractive/tsconfig.json
node .build/probes/p06-codex-noninteractive/run.js
```

脚本会在系统临时目录创建随机目录，并在成功或失败后清理。标准输出只包含版本、退出语义、事件类型计数和布尔结论；不会输出命令事件负载、模型正文或凭据。

预期顶层结果为 `"passed": true`。若拒绝审批后仍创建标记文件，探针会失败，应按安全问题处理。
