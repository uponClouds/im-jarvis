# P19 ChatGPT 令牌任务级注入与回收

- 运行者：`OWNER`
- 前置：使用独立于日常 `~/.codex` 的 Codex 登录文件
- 凭据：OWNER 显式提供专用 `auth.json`；Agent 不读取、不运行、不查看结果原文
- 临时数据：仅位于 `os.tmpdir()`，退出时全部清理

## 验证流程

脚本拒绝日常 `~/.codex/auth.json`，也拒绝仓库内的凭据文件。OWNER 提供专用登录
文件后，脚本在临时目录建立 master 副本，并连续执行 5 轮：

1. 把 master `auth.json` 复制到新的临时 `CODEX_HOME`；
2. 记录复制前 SHA-256 前 8 位，并只检查预期顶层 JSON key 是否存在；
3. 用独立 `HOME` / `CODEX_HOME` 执行一次 `codex exec --ephemeral --sandbox read-only`；
   stdin 显式关闭，单轮上限 120 秒；
4. 记录运行后哈希与 key 布尔值；
5. 原子回收任务副本，更新临时 master；
6. 删除该轮任务目录，再开始下一轮。

Codex JSONL 输出被捕获但不打印；提示词只要求返回固定合成文本且不使用工具。最终
输出仅含轮次、哈希前 8 位、文件是否变化、预期 key 是否存在和运行是否成功。
源登录文件不会被覆盖，临时 master 在五轮结束后销毁。

## 准备独立登录

由 OWNER 在仓库外创建专用 `CODEX_HOME` 并完成独立登录。不要使用日常 Codex
目录，不要把路径或文件复制到仓库。当前 `codex-cli 0.162.1` 支持 `codex login
--device-auth` 和 `codex login --with-access-token`。

OpenAI 官方文档现也支持用短期 `CODEX_ACCESS_TOKEN` 直接运行可信自动化，避免
持久化登录文件；但 P19 仍按现有设计验证 `auth.json` 刷新回收行为，以决定设计第
7.5 节是否需要改用 access token。

## OWNER 确认与运行

本探针会进行 5 次真实 Codex 对话。运行即表示 OWNER 确认使用该专用登录承担这些
请求。

```sh
pnpm exec tsc --project probes/p19-codex-token-recycling/tsconfig.json

IM_STEWARD_OWNER_CONFIRMED=P19 \
P19_CODEX_AUTH_FILE='<absolute-path-to-dedicated-auth.json>' \
P19_EXPECTED_AUTH_KEY='tokens' \
node packages/core/.build/p19-codex-token-recycling/probes/p19-codex-token-recycling/run.js
```

若当前 CLI 的顶层 key 已变化，只能根据 OWNER 本机离线检查结果调整
`P19_EXPECTED_AUTH_KEY`；不得把 key 的值或完整 JSON 输出给 Agent。

## 通过标准

- 恰好 5 轮全部成功；
- 每轮前后均为 JSON object，预期 key 存在；
- 每轮更新后的副本都成为下一轮 master；
- 记录刷新发生次数，五轮后登录仍有效；
- 临时目录全部销毁，`verdict.passed` 为 `true`。

官方参考：[Codex access tokens](https://learn.chatgpt.com/docs/enterprise/access-tokens)。
