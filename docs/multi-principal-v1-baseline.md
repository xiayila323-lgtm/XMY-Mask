# XMY-Mask 多主理人 V1.0 · 第一阶段核对

目标是由一套 OpenClaw Gateway 运行一个对外身份为「马斯克」的 `mask`。OpenClaw 负责原生收发、会话路由、工具权限和会话 SQLite。享梦游负责主理人身份、业务权限及长期业务数据。当前记录覆盖已安装版本、一次真实微信入站和离线身份索引。

## 现场结果

| 检查 | 现场结论 |
| --- | --- |
| 运行版本 | 主 Gateway 使用 Windows 安装包内的 OpenClaw 2026.11.8，微信插件为腾讯 2.4.10。 |
| 路由 | 当前 `session.dmScope` 是 `per-account-channel-peer`，Mask 现有微信账号和对端精确规则的覆盖值也相同。当前只有一条 Mask 微信精确规则。原生渠道级通配可覆盖后续受管账号，具体首选规则需先验证不会接管其他智能体的账号。 |
| 原生 SQLite | Mask 原生 Agent 目录存在 `openclaw-agent.sqlite` 和 WAL。原生会话仍按账号、渠道、对端生成键。 |
| 共享数据权限 | 全局 `memory.search.rememberAcrossConversations=true`，Mask 未设独立覆盖。Mask 具有 `read/write/edit`，`workspaceOnly` 把权限限制在工作区。多个主理人共用此工作区时，需要以主理人为单位重新验证共享回忆、文件和工具访问权限。当前没有跨人泄漏实测证据。 |
| 原生 Knowledge | 默认会话分区与同一 Agent 的私有分区是不同授权范围。上轮给独立 A 的私有库授权适用于单人。在一个 Mask 下，各主理人的长期数据授权须独立验证。 |
| 插件部署 | 主 Gateway 配置未登记仓库中的 `xmy-mask-native`。已发布仓库基线仍用单一 `config.binding`。 |

[OpenClaw 会话隔离](https://docs.openclaw.ai/concepts/session#dm-isolation) · [原生路由](https://docs.openclaw.ai/concepts/multi-agent) · [Knowledge 分区和权限](https://docs.openclaw.ai/plugins/knowledge/stores-and-access#conversation-access)

## 腾讯 2.4.10 的真实字段

| 字段 | 来源和用法 |
| --- | --- |
| `channel_id` | 原生渠道为 `openclaw-weixin`。 |
| `account_id` | 来自收到更新的腾讯机器人账号监视器。 |
| `from_user_id` | 来自腾讯 `getUpdates` 返回的消息。插件将原值映射为 `From`、`To`、`OriginatingTo`，并用该对端及机器人账号进行原生路由。 |
| `SenderId` | 厂家 2.4.10 的原始映射未填此字段。OpenClaw 2026.11.8 的部分派发钩子和工具上下文单独读取它。使用哪条可信运行时入口须经已安装版本和实际消息验证。 |
| `context_token` | 腾讯提供的会话上下文，插件按机器人账号和原始对端使用。回复需要保留原始对端及当前允许的上下文。 |

2026-12-01 核对了一条 A 号真实入站。用已安装的 OpenClaw SDK 计算会话键，确认腾讯插件与原生 SQLite 保存的是同一条消息，路由到了 Mask 直聊。历史试点适配器在后续工具权限检查处失败。本次核验覆盖发送者和原生会话，双号验证属于后续阶段。 [腾讯插件协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md)

## 身份索引与个人权限

- 用 `(channel_id, account_id, normalized_from_user_id)` 建立唯一外部身份索引。当前按不透明标识精确匹配，保留大小写，拒绝包含意外空白或控制字符的标识。出站使用原始已核验接收者。享梦游返回的 `principal_id` 是长期业务主键，允许关联多个外部身份。各外部身份继续拥有各自的原生会话键。
- 使用实际 OpenClaw SDK 计算会话键，检查同一个原生键的别名冲突。历史会话归属需要在身份解绑和服务重启后仍可查验。新会话先经可信来源确权，旧会话跨主理人重用须经受控的原生历史处置。已解析身份只代表当时的绑定事实，敏感读写、后台执行及发送前须复核有效版本。
- 索引代码支持版本有序更新、到期和撤销后的拒绝。离线验证用合成主理人及归属，真实来讯的会话匹配使用实际 SDK。现阶段从受信任端预载快照，正式身份解析、持久归属和重启后的版本校验等公司契约仍待接入。
- 个人记忆、画像、偏好、文件、附件、客户资料、任务、提醒、Knowledge 个人内容、数字人记录和成长档案的读写均由受信任的 `principal_id` 限定。工具参数只描述业务操作，由服务端提供身份。企业公共资料、角色和审核通过的正式 Skill 可以只读共享。共享工作区只放公共内容。
- 微信主理人仅进入受控业务渠道。个人文件读取、写入和交付走按归属授权的服务。需要保留 Shell 或高风险工具时使用独立执行沙箱。原生控制和运维权限继续由运维管理。[OpenClaw 信任模型](https://docs.openclaw.ai/gateway/security/trust-model)

## 出站与后台任务的最小扩展

腾讯 2.4.10 的实际入站走 `dispatchReplyFromConfig`，安装包内未找到调用原生 `before_channel_ingress` 的路径。普通消息钩子有异常后继续发送的情况，插件错误通知和内置快捷命令还存在直接发送路径。部分插件本地命令和附件处理早于普通发送者校验，媒体上传也早于最终文本消息提交。

受管微信流量的准入要能核对厂商来讯并在业务处理前确认身份。工具优先使用原生调用级投递能力，出站以真实来讯或已核准的后台任务为依据，且在最终投递时统一核对账号、对端、绑定及上下文。附件在读取和上传前核对归属。后台只接受有创建者和固定接收者的任务，用同一规则覆盖主动提醒、Automation、Cron、Heartbeat 与数字人通知。无法确认身份或路由时停止该次发送。其它智能体仍由原生路由和现有权限管理。 [OpenClaw 消息钩子](https://docs.openclaw.ai/plugins/hooks/messages)

## 会话维护和容量

当前生产没有显式设置 `session.maintenance`。安装版 Schema 接受正整数 `maxEntries` 和正时长 `pruneAfter`。同版默认值为 `maxEntries=5000`、`pruneAfter=30d`、`mode=enforce`。档案归档和物理空间预算独立于未归档会话上限。同版默认物理预算为每 Agent 10 GiB，达到清理条件时将使用量压到预算的 80%，冷存储默认关闭。活跃或受保护会话可以暂时超出条数上限。

测试的条数预算按保留期内需保持未归档的原生会话键数量、保护态或其他会话和实测余量计算。`pruneAfter` 依据业务要求的活跃和回访窗口。先记录默认策略下的归档和查询结果，再用同一套测试 Gateway 核对目标策略。当前仅确认场上默认值，具体业务保留期限、磁盘预算和生产设置待容量验证和授权。 [OpenClaw 会话维护](https://docs.openclaw.ai/reference/session-management-compaction/maintenance)

容量验收在同 Gateway 双号闭环之后开展。用 13,000 条合成身份测唯一性、增量更新及检索，用原生会话 API 测大量会话生成、留存和查询，再测 SQLite 并发读写、锁竞争、消息路由和同步队列。报告分别记注册主理人数、映射身份数、观察窗口内使用人数、同时处理的任务数、消息吞吐及延迟、磁盘容量、排队量和失败率。腾讯机器人连接数和微信侧吞吐另行测量。

## 公司数据和验收条件

原生 SQLite 保存会话。插件本地状态限于授权索引缓存、短期任务、发送记录和待同步队列。沿用现有公司数据库与 API 作为画像、成长档案和企业经验的权威来源。现有事件队列和幂等回执可继续使用，经确认后补齐按主理人分区、增量游标、异步占用、有限重试、断点续传、记录版本和同步状态。正式映射路径、授权方式、解绑与版本语义仍待公司接口确认。[公司 API 对接草案](company-api.md)

同一套获准测试 Gateway 的实际验证需要第二个独立测试微信号、两个已确认的测试主理人绑定及可使用的测试配置。先验证真实身份、独立的原生 Session Key 和陌生身份拒绝，再验证本人文件和记忆可访问、交叉访问被拒绝、发送目标及附件归属正确。生产 Gateway、微信授权和生产配置未经新确认维持现状。
