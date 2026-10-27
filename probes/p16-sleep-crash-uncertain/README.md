# P16 休眠补拉与崩溃后 uncertain

- 运行者：`OWNER`
- 前置：P01 历史读取与 P03 user 身份发送均可用
- 写操作：补拉完成后，向测试会话发送 1 条固定合成消息
- 凭据：OWNER 本机 `lark-cli` 专用 profile
- 临时数据：仅位于 `os.tmpdir()`，父进程结束时递归清理

## 阶段一：30 分钟休眠补拉

脚本记录开始时间后固定暂停 30 分钟。期间测试账号在仅含测试成员的测试会话发送
恰好 `P16_EXPECTED_MESSAGE_COUNT` 条合成消息，且不要有其他账号发言。恢复后脚本
用 user 身份按开始/结束时间补拉，最多 20 页，并在内存中按 message ID 去重。

补拉使用官方 `/open-apis/im/v1/messages` 原始接口并显式跟随页游标，因为展示型
快捷命令会把 `create_time` 格式化到分钟。原始秒级时间戳在内存中规范化为毫秒。

输出只包含原始条数、唯一条数、重复数、预期数和缺失数；正文、sender、message ID
和 chat ID 都不会输出。

## 阶段二：发送中 `SIGKILL`

1. 父进程在 `os.tmpdir()` 创建权限受限的临时账本目录；
2. 发送 worker 原子写入 `state: sending`、`sendAttempts: 1`；
3. worker 以 user 身份发送固定文本 `P16 synthetic uncertain-send test.`；
4. Lark 确认发送后，worker 只向父进程输出固定完成事件，不更新账本；
5. 父进程立即对 worker 发送 `SIGKILL`；
6. 新 recovery worker 读取账本，把 `sending` 原子转换为 `uncertain`；
7. recovery 路径不调用 `lark-cli` 发送，`sendAttempts` 必须仍为 1。

账本仅含随机 operation/idempotency key 和状态，不含 token、消息正文或真实 ID。

## OWNER 确认与运行

运行命令即表示 OWNER 已确认：使用指定测试会话完成 30 分钟补拉，并在补拉后发送
上述一条固定合成消息。整个运行略长于 30 分钟。

```sh
pnpm exec tsc --project probes/p16-sleep-crash-uncertain/tsconfig.json

IM_STEWARD_OWNER_CONFIRMED=P16 \
P16_TEST_CHAT_ID='<test-chat-id>' \
P16_EXPECTED_MESSAGE_COUNT='<N>' \
LARK_PROFILE='<owner-test-profile>' \
node packages/core/.build/p16-sleep-crash-uncertain/probes/p16-sleep-crash-uncertain/run.js
```

不要中断父进程；脚本会自行 `SIGKILL` 发送 worker。真实 chat ID 只放当前终端环境
变量，不要写入仓库或 RESULT。

## 通过标准

- 休眠至少 30 分钟；补拉唯一条数等于 N，重复数为 0；
- 发送完成后确实观察到 worker 的 `SIGKILL`；
- 重启恢复状态为 `uncertain`；
- 恢复前后 `sendAttempts` 均为 1，未自动重放；
- `verdict.passed` 为 `true`。
