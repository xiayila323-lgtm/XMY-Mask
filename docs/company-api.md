# 公司后台接口对接草案

阶段一使用本机模拟请求和合成数据。下列接口描述逻辑合同，正式路径、身份字段和现有接口的复用范围由双方核对。

## 通用约定

服务凭证需区分测试和生产，并按业务用途分配权限。服务端从可信渠道绑定或小程序登录上下文解析用户和调用来源。请求正文中的用户 ID 和来源用于传值及审计，由服务端重新核验。消费端通过 `requestId` 定位请求，写入通过 `eventId` 或 `taskId` 幂等。ID 冲突且内容不同应进入对账。调用日志保留结果、耗时和相关 ID，避免输出明文凭证或聊天原文。

| 逻辑接口 | 输入及认证 | 输出与权限 |
| --- | --- | --- |
| 账号绑定及身份解析 | 专用服务凭证，渠道、账号、发送方、绑定确认或解绑动作 | 主理人稳定 ID、授权范围、绑定版本、启停状态。绑定需要公司侧确认。 |
| 画像读取和更新 | 主理人 ID、版本、显式偏好或推断及证据引用 | 对授权的本人服务返回最新版本。更新使用版本前置条件。 |
| 事件增量同步 | 事件 ID、主理人 ID、事件类型、发生时间、脱敏上下文及可选任务 ID | 按事件 ID 返回确认或重试判定。仅采集同步凭证可写。 |
| 成长档案 | 主理人 ID、统计区间、实际执行结果和证据 | 查询档案与提交分析，按主理人和版本隔离。 |
| 数字人能力目录和调用 | 能力 ID、任务 ID、允许传递的画像和上下文 | 八位现有数字人及分功能授权、交付结果、调用状态。 |
| 专业权限校验 | 已核验的主理人、调用来源、数字人与功能 ID | 允许、拒绝或小程序承接，交付等级和配额由后台决定。实际调用重复校验。 |
| 小程序任务承接 | 创建用受限服务凭证、任务 ID、上下文和有效期。领取须用小程序登录凭证 | 当前主理人可读取自己的任务，返回路由和承接状态。 |
| 小程序结果回传 | 任务 ID、结果 ID、执行状态和反馈 | 返回回执。按结果 ID 去重，并供后续画像和成长分析引用。 |
| 企业经验 | 脱敏案例、证据、确认状态及审核人 | 创建候选、审核和授权检索；正式经验需有可追溯的执行证据。 |
| Skill 版本和配置 | Skill ID、版本、散列、审核状态、渠道配置版本 | 生产拉取批准版本；支持差异和回滚。候选写入与正式发布权限独立。 |
| 公司知识查询 | 服务凭证、主理人授权范围、检索问题、结果上限 | 只读返回授权内容及来源。 |

## 微信查享梦游旅游产品

哥伦布通过现有 `xmy_mask_capabilities` 登记为 `columbus.travel-products`，由 `xmy_mask_dispatch` 调用。旅游产品查询继承腾讯微信插件已验证的连接和 OpenClaw 的 Mask 会话路由。其他公司专业能力继续使用原有的目录和 JSON 授权接口。

本地联调使用腾讯原版微信插件、现有的 Mask 微信会话路由，以及 `xmy-mask-native` 的原生腾讯通道模式（`officialTransport: true` 与已有 `managedAccountIds` 设置）。在 `plugins.entries.xmy-mask-native.config` 合并下列字段。

```json
{
  "columbus": {
    "origin": "https://opc.example.invalid",
    "companyId": "__OPC_COMPANY_ID__"
  }
}
```

- `columbus.origin`、`columbus.companyId` 和 Gateway 环境变量 `XMY_MASK_OPC_TOKEN` 用于 OPC 接口。服务凭证留在运行环境。已通过腾讯微信渠道连接到 Mask 的微信用户沿用原授权。
- 测试环境支持通过 `POST /api/v1/auth/login` 获取测试管理员的 `company_id` 和 `access_token`。把同一次登录返回的值分别用于 `columbus.companyId` 和 `XMY_MASK_OPC_TOKEN`。有效的管理员 Bearer Token 可通过流式接口的服务签名校验。
- Mask 每次请求优先读取 Gateway 状态目录 `.env` 中的 `XMY_MASK_OPC_TOKEN`，可在不重启 Gateway 的情况下轮换。文件或该字段缺失时使用进程环境。文件读取失败或显式留空时，视为当前缺少可用凭证。
- OPC 按 Company-ID 和 `app_id` 保留工作流追问状态。同一个测试 Company-ID 下只使用合成测试需求。正式多主理人开放前，需要 OPC 提供并验证按主理人分开的查询上下文。
- `POST /api/v1/studio/chat/stream` 使用工作流 `app_4b778a057b8044039bed93fb`。请求 `message` 取当前微信原话。最终正文按 `message_id` 合并。只收到工作流步骤时，成功结束后交付明确标记为最终输出的已完成消息。海报从最终结果的结构化媒体读取，由原会话通过腾讯插件回传。空响应和查询失败会分别提示，只有哥伦布明确给出无匹配结果时才报告无匹配。中间步骤、用量和原始错误留在内部。
- 开发机代理给资源域名返回 Fake-IP 时，可设置 `columbus.posterDns.host` 为资源域名，`columbus.posterDns.endpoint` 为其 DNS-over-HTTPS 解析接口。解析结果仍由 OpenClaw 原生媒体接口校验和固定，其他域名走系统 DNS。

实机验收用已授权的微信账号发送一条正常的找团需求，核对同一会话的产品正文、哥伦布实际返回的海报和手机收件状态。 [哥伦布 API 文档](https://testserver-opc.xmy.club/#/apps/app_4b778a057b8044039bed93fb?tab=api)

2026-12-03 测试环境健康检查返回 HTTP 200。仅携带 Company-ID 直连流式接口时返回 `401 missing_opc_service_signature`。已核对 OPC 测试接入说明的管理员 Bearer 方式，真实调用待配置有效令牌。默认 DNS 把公司资源域名解析为代理的 Fake-IP，原生媒体校验拒绝下载。使用公网 DNS 解析后，安装版 OpenClaw 媒体接口读回了三张 JPEG。

## 第一阶段已运行的模拟合同

`POST /v1/events:upsert` 由同步服务使用本机模拟后台凭证调用。请求示例：

```json
{
  "id": "deterministic-event-id",
  "owner": "demo-a",
  "kind": "message.received",
  "content": "写一份会议纪要",
  "taskId": null,
  "created": 1810000000000
}
```

成功响应示例 `{"id":"deterministic-event-id","duplicate":false}`。同 ID 重传返回相同确认 ID，`duplicate` 为 `true`。收到超时、`503` 或错误回执时保留队列，下次重试。

`POST /v1/professional:invoke` 接受 `id`、`source`、`owner`、`requestId` 和 `query`。模拟后台按登记能力和主理人授权重新验证，成功返回 `{"reply":"…"}`。二级交付只返回摘要。三级流程经本地任务接口模拟单人领取。

`POST /api/ingress/events` 使用每位模拟主理人的独立测试凭证。示例 `{"kind":"message.received","account":"demo-account","peer":"demo-peer-a","sourceId":"msg-1","content":"写一份会议纪要"}`。接入服务依据凭证及发送方匹配并返回 `id`、`duplicate`。相同 ID 可安全重试。

`POST /api/ingress/dispatch` 接受 `query` 与可选 `requestId`。动作包括 `openclaw`、`completed`、`miniapp`、`denied` 和 `degraded`。三级动作附带 `taskId`。

`GET /api/test/tasks/{taskId}` 用对应模拟身份验证任务归属，成功返回脱敏上下文。不存在和跨用户访问均返回 `404`。同步任务另有仅允许启动同步的凭证，接口为 `POST /api/jobs/sync`。

错误约定包括 `400` 参数错误、`401` 凭证缺失或无效、`403` 未授权、`404` 找不到资源、`409` 版本冲突（正式接口待实现）、`413` 请求过大和 `503` 临时不可用。正式版本需要补齐错误码、签名、超时、配额、权限审计和数据保留协议。
