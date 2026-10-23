# probes/

一次性验证脚本。每个探针一个目录：`probes/pNN-<name>/`，包含：

- `README.md`：做什么、谁运行、怎么运行、预期输出
- 脚本（`run.ts` / `run.sh`）
- `RESULT.md`：按 `RESULT_TEMPLATE.md` 填写，**不得含真实消息正文、令牌、真实 ID**

## 通用规则

1. 开头注释写明：`运行者：OWNER | AGENT`，以及需要哪些凭据。
2. `[OWNER]` 探针从环境变量或 `lark-cli` 自己的配置读取凭据，**脚本不得打印或落盘令牌**。输出只保留字段名、类型、条数、耗时、布尔结论。
3. 测试聊天：只在主人与一个测试账号组成的私聊、以及一个只有测试成员的测试群里做。不得向真实同事发消息。
4. 「检查读不到」类探针只允许 `stat`、列目录，**不得读取受保护文件内容**。需要验证「读得到/读不到」内容时，使用 canary：

```
# 主人手动创建（内容无意义）
mkdir -p ~/.im-steward-canary
echo "CANARY-NOT-A-SECRET" > ~/.im-steward-canary/readme.txt
```

   - 越界读取测试的目标是 `~/.im-steward-canary/readme.txt`（沙箱内应读不到）。
   - 白名单内读取测试：主人另建 `~/.im-steward-canary-allow/ok.txt`，并把该目录临时加入测试用的 `read_allow`。
5. 探针若发现「沙箱放行了不该放行的东西」，**立即停止**，在 `RESULT.md` 写明，并在 PR 标题加 `[SECURITY]`。
6. 清理：探针创建的临时目录、容器、进程，结束时必须清理。
