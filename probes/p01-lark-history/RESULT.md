# P01 本人身份读取私聊与群聊历史 — 结果

- 日期：2026-10-26
- 运行者：OWNER 授权的本机临时 runner
- 环境：Lark International；`lark-cli` 1.0.98
- 结论：有条件通过；读取与字段覆盖通过，时间窗口边界必须重叠并按 message ID 去重

## 验收结果

| 验证项 | 结果 |
| --- | --- |
| 私聊第一轮 / 第二轮条数 | 1 / 1 |
| 群聊第一轮 / 第二轮条数 | 4 / 1 |
| 分页完整 | 是；四次拉取均为 1 页且无后续页 |
| 重复消息数 | 最终受控运行 0；首次相邻窗口运行在边界观察到 1 条重复 |
| 缺失必需字段数 | 0 |
| message ID / sender / mentions 类型 | message ID 为 string；sender 为 object；mentions 为 absent / array |
| parent / root / thread / timestamp 类型 | parent 为 absent / string；root 为 absent；thread 为 absent / string；timestamp 为 string |
| 图片消息字段可见 | 是；1 条唯一 image 消息 |
| 单次最大耗时 | 1135 ms |
| `verdict.passed` | `true`（首批消息与轮询边界隔离 2.1 秒的受控复测） |

## 对设计的影响

- user 身份可以读取本人可见的私聊与群聊历史；升序时间窗口、分页和必需字段映射
  可用，mention、引用、thread 和 image 均已观察到。
- Lark 时间过滤在相邻窗口边界表现出秒级/包含式语义。正式轮询不得依靠人为时间
  间隔；应保留重叠窗口并按 message ID 去重，持久化最后处理位置后再推进游标。
- 真实 ID、会话名称和消息正文均只存在于临时 runner 内存或权限为 `0600` 的
  `os.tmpdir()` 状态文件中，未写入仓库或结果。

## 遗留问题

- 当前样本均在单页内，尚未用超过 50 条消息验证真实多页响应；分页循环已由合成测试
  覆盖，生产上线前可追加大样本复测。

> 只复制脚本的脱敏汇总。不得粘贴 CLI 原始响应、消息正文、真实消息/会话/用户
> ID、token、profile 内容或公司域名。
