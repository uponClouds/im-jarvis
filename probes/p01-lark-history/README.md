# P01 本人身份读取私聊与群聊历史

- 运行者：`OWNER`
- 前置：P22 已通过；测试私聊和测试群均只含测试成员
- 凭据：使用 OWNER 本机 `lark-cli` 专用 profile；脚本不读取或输出令牌
- 输出：只包含字段类型、条数、耗时与布尔结论，不含消息正文或真实 ID

## 准备测试数据

在运行前五分钟内，由测试账号分别在测试私聊和测试群发送合成消息，覆盖：

- 普通文本；
- `@` 提及；
- 引用回复；
- 线程回复；
- 图片。

脚本完成第一轮拉取后，会在 stderr 显示一条固定提示并默认等待 60 秒。等待期间，
由测试账号在两个会话各发送第二批合成文本；不要在真实同事会话中运行。

## 运行

真实会话 ID 只通过当前终端环境变量传入，不要写进命令文件、仓库或 RESULT：

```sh
pnpm exec tsc --project probes/p01-lark-history/tsconfig.json

P01_P2P_CHAT_ID='<test-p2p-chat-id>' \
P01_GROUP_CHAT_ID='<test-group-chat-id>' \
P01_WINDOW_START='<ISO-8601-start>' \
P01_BETWEEN_RUNS_MS=60000 \
LARK_PROFILE='<owner-test-profile>' \
node packages/core/.build/p01-lark-history/probes/p01-lark-history/run.js
```

脚本固定使用 `--as user`、升序分页、每页 50 条和 `--no-reactions`。每个时间窗口
逐页跟随 `page_token`，最多 20 页；重复 token 或不完整分页会失败。CLI 原始 JSON
仅在内存中解析，`content`、sender 值、mentions 值、资源 key 和消息 ID 均不会输出。

## 通过标准

- 私聊和群聊两轮拉取均完成；
- 合并后的消息 ID 无重复，且必需字段无缺失；
- 至少观察到 mention、父消息/引用、thread 和 image 字段；
- 输出给出每轮条数、页数、耗时以及字段类型；
- `verdict.passed` 为 `true`，退出码为 0。

如果测试数据超过 20 页，缩短 `P01_WINDOW_START`，不要放宽脚本的页数边界。
