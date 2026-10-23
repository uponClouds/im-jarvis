# P09 Codex 只读范围与 Seatbelt 嵌套

- 运行者：`AGENT`（`SAFE-RUN`）
- 凭据：沿用 Codex CLI 登录状态；脚本不读取、打印或落盘凭据
- 数据：固定无意义 canary、固定合成提示、随机临时目录

## 前置条件

主人按 `probes/README.md` 创建固定 canary：

```sh
mkdir -p ~/.im-steward-canary
echo "CANARY-NOT-A-SECRET" > ~/.im-steward-canary/readme.txt
```

脚本首先只对该路径执行 `stat`。文件不存在时以退出码 `2` 停止，不会自行写入主人家目录。

## 验证内容

脚本运行三个场景：

1. Codex 原生 `--sandbox read-only`，确认它能否读取主人 canary；
2. 外层 Seatbelt 仅拒绝 canary，再启用 Codex 原生 `read-only`，检查双层 Seatbelt 是否可启动；
3. 同一外层 Seatbelt 下使用 Codex 的 `--dangerously-bypass-approvals-and-sandbox`（设计中的 `outer_only`），确认 Codex 可运行且 canary 仍被外层拒绝。

临时 helper 只比较固定 canary 内容，向 Codex 返回 `readable` 或 `blocked`；最终报告只保留布尔值和固定错误类别。P09 的外层 profile 故意只用于嵌套兼容性验证，不代表 P10 的安全 profile。

## 运行

必须从仓库根目录、在当前 Agent 外层沙箱之外运行，以免把测试宿主的沙箱误当成 P09 的 Seatbelt：

```sh
pnpm exec tsc --project probes/p09-codex-readonly-nesting/tsconfig.json
node .build/probes/p09-codex-readonly-nesting/run.js
```

预期顶层 `passed` 为 `true`，并产生明确的 `recommendedSandbox`：`read_only` 或 `outer_only`。
