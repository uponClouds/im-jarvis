# P10 macOS Seatbelt provider

- 运行者：`AGENT`（`SAFE-RUN`）
- 凭据：沿用 Codex CLI 登录状态；脚本不解析、打印或落盘凭据
- 数据：固定合成提示、固定 canary、随机临时目录

## 验证内容

探针生成一份 `(deny default)` Seatbelt profile，并按以下顺序执行：

1. 将 Codex、`codex-code-mode-host`、Node 和已编译 probe 模块复制到 `os.tmpdir()` 下的只读运行目录；
2. 给沙箱内 Codex 设置临时 `HOME` 与 `CODEX_HOME`，登录文件只通过指向宿主登录文件的精确只读符号链接暴露；
3. 启动只记录目标 host 的本地 HTTP CONNECT 代理；Seatbelt 网络规则只允许访问该随机回环端口；
4. 在 profile 内运行 P08 八项自检，并将结果经沙箱外接口写入临时 SQLite；
5. 仅在自检全部通过后，启动真实 Codex CLI，保留内层 `--sandbox read-only`，完成一次模型对话并调用一次合成 MCP 网关工具；
6. 校验非 OpenAI 代理目标被拒、网关恰好调用一次，然后清理整个临时目录。

探针不会输出提示正文、工具参数、登录数据、HTTP 头或响应正文。代理日志只保留 host；MCP 生命周期日志只保留固定方法名。

## Seatbelt 放行理由

- macOS 系统库、加载器、标准运行时文件与少量系统服务：Node、Codex 和 TLS 初始化所需；
- 临时运行目录：只读加载精确复制的可执行文件和 probe 模块；
- 显式 `read_allow`：只读 canary；
- 临时任务工作区：唯一的文件写入范围；
- Codex 登录文件：单文件精确只读，用于临时 `CODEX_HOME` 中的链接目标；
- `sandbox-exec`、Codex、Code Mode host、Node：仅允许这些精确可执行路径；
- 随机回环端口：同时承载模型出口代理与网关边界验证，禁止直连外部地址。

OpenAI host 后缀清单只用于完成 P10；P21 仍需抓取并验证最小域名清单。

## 运行

必须从仓库根目录、在当前 Agent 的外层沙箱之外运行，否则测试到的是上层沙箱而不是本探针生成的 profile：

```sh
pnpm exec tsc --project probes/p10-macos-seatbelt-provider/tsconfig.json
node packages/core/.build/p10-macos-seatbelt-provider/probes/p10-macos-seatbelt-provider/run.js
```

预期进程退出码为 `0`、顶层 `passed` 为 `true`，P08 八项均为 `pass`，`gatewayCalls` 恰好为一个 `gateway_probe`。
