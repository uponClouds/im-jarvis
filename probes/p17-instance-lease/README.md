# P17 实例租约互斥

- 运行者：`AGENT`
- 凭据：不需要
- 数据：合成实例 ID、临时 SQLite 数据库和模拟发送记录
- 副作用：仅创建 `os.tmpdir()` 下的临时目录和两个本地子进程，结束时全部清理

## 验证内容

探针让两个独立 Node 进程在同一个未来时间点竞争 `instance_lease`
单行记录。获取和接管使用一条原子 SQLite UPSERT：当前持有者可以续租，其他
实例只能在 `expires_at` 到期后替换持有者。

初始持有者每隔 TTL 的四分之一发送一次心跳。未持有租约的进程会故意尝试一次
模拟发送，发送门必须拒绝且不得写入发送记录。父进程随后用 `SIGKILL` 模拟持有者
崩溃；待机进程持续轮询，并在租约到期后接管及完成一次合法模拟发送。

探针只输出实例 ID、时间、布尔判定和计数，不处理或输出消息正文。模拟发送表仅供
验证租约门控，不连接网络或真实 IM。

## 运行

```sh
pnpm exec tsc --project probes/p17-instance-lease/tsconfig.json
node packages/core/.build/p17-instance-lease/probes/p17-instance-lease/run.js
```

成功条件是退出码 `0`、`verdict.passed: true`，并同时满足：

- 两个进程近同时竞争，初始只有一个 active；
- 任意时刻最多一个 active；
- `SIGKILL` 后待机实例在一个 TTL 判定窗口内接管；
- 未持有者的模拟发送被拒绝；
- 两条模拟发送记录分别来自崩溃前和接管后的合法持有者。

## 单元测试

```sh
pnpm exec vitest run probes/p17-instance-lease/run.test.ts
```

测试覆盖原子互斥、心跳身份约束、到期边界接管、发送门控、子进程事件解析和验收
判定的全部失败分支。
