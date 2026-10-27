# P21 出口代理域名清单

- 运行者：`OWNER`
- 凭据：显式提供独立于日常 Codex 的登录文件
- 网络：运行两次真实 Codex 合成对话
- 临时数据：登录副本仅位于 `os.tmpdir()`，结束后清理

## 代理安全边界

探针在 `127.0.0.1` 随机端口启动 HTTP CONNECT 代理，不做 TLS 解密，不读取请求
路径、header、body 或 token，只保留小写 hostname 集合。

代理固定只接受端口 443 的公开 DNS hostname，并拒绝：

- IP 字面量、localhost、`.localhost`、`.local`；
- 回环、私网、链路本地、共享地址、组播、保留/文档地址的 DNS 解析结果；
- 带用户名、路径、query 或 fragment 的 CONNECT target。

这层拒绝在观察模式同样生效，防止探针成为本机或内网的开放代理。

若 OWNER 的系统代理使用 `198.18.0.0/15` fake-IP，可显式设置
`P21_ALLOW_FAKE_IP=1`。该开关只豁免这一段 fake-IP，其他回环、私网、文档与保留
地址仍拒绝；默认不启用。

## 两阶段验证

1. **观察模式**：所有安全的公开 hostname 均可连接；完成一次合成 Codex 对话并
   记录 CONNECT hostname；
2. **白名单模式**：冻结第一阶段 hostname 集合；第二次合成对话只允许完全匹配的
   hostname，其他域名返回 403 并进入 `blockedHosts`。

Codex 使用独立临时 `HOME` / `CODEX_HOME`，同时设置大小写形式的 `HTTP_PROXY`、
`HTTPS_PROXY`、`ALL_PROXY`。stdin 显式关闭、单轮上限 120 秒，模型 JSONL 不读取、
不打印。转发 socket 的错误只销毁对应连接，避免客户端提前关闭触发未处理的
`EPIPE`。

## OWNER 确认与运行

运行即表示 OWNER 确认使用专用 Codex 登录执行两次固定合成对话。登录文件必须在
仓库外，脚本拒绝日常 `~/.codex/auth.json`。

```sh
pnpm exec tsc --project probes/p21-codex-egress-domains/tsconfig.json

IM_STEWARD_OWNER_CONFIRMED=P21 \
P21_ALLOW_FAKE_IP=1 \
P21_CODEX_AUTH_FILE='<absolute-path-to-dedicated-auth.json>' \
node packages/core/.build/p21-codex-egress-domains/probes/p21-codex-egress-domains/run.js
```

仅在确认本机代理使用上述 fake-IP 网段时添加 `P21_ALLOW_FAKE_IP=1`。

## 通过标准

- 观察模式对话成功且至少记录一个 hostname；
- 白名单模式对话成功；
- 未观察到的 hostname 被拒绝；即使 `blockedHosts` 非空，只要白名单对话仍成功，
  也证明冻结集合足以完成该次对话；
- 未发现代理绕过，临时登录目录已清理；
- `verdict.passed` 为 `true`。

`observedHosts` 是当前 Codex 版本、账号类型、区域和时间点下的最小实测集合，不应
永久硬编码。升级 Codex 或认证方式后必须重跑；生产出口代理对未分类域名继续默认
拒绝。
