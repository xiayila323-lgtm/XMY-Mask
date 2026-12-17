# 微信扫码绑定接口

## 公网微信连接页

主理人打开 [Mask 微信连接](https://msk.xmy.club/)，点击「生成我的二维码」。每个页面独立取码。保持页面打开，按手机提示扫码、确认，必要时在原页面输入数字。显示「微信已连接 Mask」后，在微信 ClawBot 私聊发送第一条消息，核验实际回复和个人工作区。

域名接入只提供微信连接。当前没有公司登录或手机号校验，能访问入口的人均可尝试绑定。来源检查只约束浏览器请求，不能证明主理人身份。公司账号、业务授权和额度由后续账号接入处理。

### 同源网页接口

下表均相对当前页面根地址。浏览器请求由页面服务接收，管理凭证和上游绑定密钥仅由服务器持有。禁止将后台认证信息放进前端、URL 或日志。

| 方法 | 路径 | 请求和返回 |
| --- | --- | --- |
| GET | `/`、`/page.css`、`/page.mjs`、`/events.mjs` | 分别请求页面与三个静态资源 |
| HEAD | `/api/mask/wechat/bind` | 可选预热。204 表示受理，不生成二维码 |
| POST | `/api/mask/wechat/bind` | 空请求体，不传 `{}`。200 后持续读取 `text/event-stream` |
| POST | `/api/mask/wechat/bind/verify` | 仅在 `verify_required` 时提交。202 空响应，继续等待原始事件流 |

三个 API 请求均携带 `X-Mask-Page: 1`。用 `fetch` 读取 POST 的返回流，不能改成 GET。浏览器自动发送 Host 和 Origin，前端不需要设置这两个请求头。预热可以没有 Origin，两个 POST 均须同源。每次点击只创建一次，不能在等待期间自动重发。

```http
POST /api/mask/wechat/bind HTTP/1.1
Host: msk.xmy.club
Origin: https://msk.xmy.club
X-Mask-Page: 1
Content-Length: 0
```

```text
event: qr
data: {"ticket":"<ticket>","image":"<data-URL>","expiresAt":"<UTC-ISO-8601>"}

event: status
data: {"status":"verify_required"}
```

按空行分隔事件，解析每条 `data` 的 JSON。将 `image` 直接赋给图片的 `src`，用 `expiresAt` 显示到期时间。`ticket` 仅保存在该页面内存中，断开或结束后失效。不要将二维码或验证码转发给别人。二次验证示例中的数字需替换为手机显示的最新字符串，保留开头的零。

```http
POST /api/mask/wechat/bind/verify HTTP/1.1
Host: msk.xmy.club
Origin: https://msk.xmy.club
X-Mask-Page: 1
Content-Type: application/json

{"ticket":"<ticket>","code":"001234"}
```

网页只从原请求接收状态，完整状态表见下文。400 检查空请求体或验证参数，403 核对来源和转发，404 核对路径或已失效票据，409 表示当前不接受验证，413 表示验证请求过长，415 表示验证格式错误。页面服务遇到上游异常可能返回 502，预热失败可能返回 503。200 还需收到 `qr` 事件才表示取码成功。

### 页面服务与 HTTPS 代理

1. 页面服务环境变量设为 `MASK_WECHAT_PAGE_ORIGIN=https://msk.xmy.club`，只填一个 HTTPS 来源，不加路径、尾斜杠或账号信息。不设置时只允许原本机入口。服务始终监听 `127.0.0.1`，`MASK_WECHAT_PAGE_PORT` 仅指定页面端口，Gateway 地址从运行配置读取。
2. 域名配置有效 HTTPS 证书，HTTP 跳转 HTTPS。仅按上表转发必要方法和路径到页面服务，禁止把 Gateway、原始绑定密钥接口和任意子路径转发给浏览器。Nginx 保留原始 Origin，向页面服务传 `Host $host`，用 `X-Forwarded-Proto $scheme` 覆盖来访请求的同名头。不要把公网来源改写为本机来源。页面服务不采信 `X-Forwarded-Host`。
3. 禁用响应缓冲和缓存，允许持续连接。页面服务沿用网关约 15 秒一次的 `: waiting` 注释保活。前端忽略注释，继续等待原连接的状态事件，不重复取码。建议代理读取超时至少 360 秒。多实例时确保验证码回到持有这张票据的页面服务。部署前确认无正在等待的扫码，只更新页面服务即可，无需重启 Gateway 或修改微信授权。

## 本机 HTML 连接页

在安装 OpenClaw 和原版腾讯插件的电脑上，用 Node.js 24.2 或更新版本运行 `npm run wechat:page`，打开 [Mask 微信连接](http://127.0.0.1:18790/)。Windows 也可运行 `scripts/Open-WechatPage.ps1`，自动启动或复用页面服务并打开浏览器。配置从 `OPENCLAW_CONFIG_PATH`、`OPENCLAW_STATE_DIR` 或当前用户的默认目录读取。配置不在默认位置时，可以给脚本传 `-ConfigPath`。本机页面使用 18790 端口，复用原有 Gateway。

1. 每人打开一个页面，点击「生成我的二维码」。其他人可以同时点「为另一个微信打开新页面」。请勿共用或转发二维码。
2. 分别扫码，按手机提示确认。若要求验证数字，在各自的原页面提交。收到连接结果之前请保持页面打开。
3. 连接成功后，用各自的微信在「微信 ClawBot」里发第一条私聊。首次真实入站时挂载该微信对应的工作区。

[HTML](../services/wechat-page/index.html) 通过本机页面服务访问，不能只复制单个 HTML 文件运行。页面服务只监听本机回环地址，限定可用路径和浏览器来源。浏览器请求与下文同路径的 HEAD 和 POST，服务端代附认证并用腾讯插件随附的库本地绘码。浏览器只拿到图片、到期时间、随机临时票据和状态。验证数字由页面 POST 到 `/api/mask/wechat/bind/verify`，页面服务用临时票据找到本次绑定的密钥。连接结束或页面断开时删除票据。

本机地址仅能在服务所在机器访问，其他设备请使用配置好的 HTTPS 域名。公司服务端如果自行接入，可在自己的用户会话内调用下方内部接口。

## 服务端调用

接口从 `xmy-mask-native` 0.2.5 起在现有 OpenClaw Gateway 上注册。它面向受信任的服务端，复用 Gateway 的 HTTP 认证和 `operator.admin` 权限。调用方负责将二维码内容展示给对应用户。手机绑定、主理人编号、业务权限和额度均不在本接口写入。

打开扫码页时，服务端可选用同一权限发送 `HEAD /api/mask/wechat/bind`。204 表示已受理预加载，仅导入腾讯登录模块，不取码、不启动登录。每个接口实例最多保留一个空闲线程，60 秒未用会释放。用户点击后再发 POST，每次登录独占线程，结束后销毁。直接发 POST 仍然可用。

取码成功时，`Server-Timing` 只记录毫秒数。`load` 是本次登录启动和线程通信等开销，`weixin` 是腾讯原生取码函数的耗时，含读取本机账号和网络请求。两者均不含用户扫码与确认时间。

## 一次请求完成绑定

在已启用原版微信传输的 Gateway 上调用以下接口。示例里的令牌仅供服务端使用，不能下发给浏览器或小程序。接口不接受指定微信、接收者、路由、工作区或数字人 ID。

```http
POST /api/mask/wechat/bind HTTP/1.1
Authorization: Bearer <gateway-admin-credential>
Accept: text/event-stream
Content-Length: 0
```

保持此请求直到收到终态。每次调用创建独立临时扫码会话。第一帧返回用于生成二维码的腾讯原始内容，按原文编码，不能把 `id` 或 `bindKey` 编进二维码。截止时间以返回的 UTC 时间为准，最长 5 分钟。下列值为示例。

```text
event: qr
data: {"id":"<id>","status":"waiting","expiresAt":"<ISO-8601>","bindKey":"<private-key>","qrContent":"<tencent-qr-content>"}

event: status
data: {"id":"<id>","status":"connecting"}

event: status
data: {"id":"<id>","status":"connected"}
```

接口在原请求授权下自动完成确认、保存、启动和检查。无需轮询来驱动绑定。原请求在确认前断开会取消等待。已经提交给宿主的操作可能完成，不要因断流直接重扫。代理须关闭响应缓冲，允许持续连接。服务端只保留短期状态，结束后 5 分钟清理，进程退出后不保留临时票据。

## 查询与二次验证

以下两个辅助请求均使用创建请求的管理员身份，另带请求头 `X-Mask-Bind-Key: <bindKey>`。绑定密钥只出现在第一帧，日志和查询参数中不要记录密钥、验证码或二维码。未知、过期或归属不符的票据统一返回 404。

| 方法和路径 | 何时使用 | 返回 |
| --- | --- | --- |
| `GET /api/mask/wechat/bind/{id}` | 按需查询状态 | 200，JSON 仅含 `id` 和 `status` |
| `POST /api/mask/wechat/bind/{id}/verify` | 原请求收到 `verify_required` 时提交 JSON `{"code":"<手机显示的数字>"}`，按字符串保留前导零 | 202 仅表示输入已转交，等待原请求的最终结果。非验证阶段返回 409 |

| 状态 | 含义 |
| --- | --- |
| `waiting`、`verify_required`、`connecting` | 等待扫码确认、等待手机验证码、正在注册并检查监听 |
| `connected` | 已核对腾讯凭据落盘、Mask 路由、工作区和新账号的 configured、running 状态。实际收发仍要由真实微信验证 |
| `already_bound` | 腾讯提示已绑定，或出现已有账号、同一微信用户。没有覆盖凭据或重新分配归属，不能用作本次新增成功的证据 |
| `storage_unconfirmed` | 写入账号或索引未能确认。保留现场，核对腾讯账号索引与文件，避免重复写入 |
| `activation_unconfirmed` | 授权已保存，启动状态未确认。先查 `channels.status`，必要时仅对已核实的新号调用 `channels.start` |
| `expired`、`cancelled`、`failed` | 已过期、客户端取消或流程失败。若已进入 connecting，先核对账号状态 |

## 原生能力与边界

- 使用原版腾讯插件 2.4.10 的取码、等待、保存账号和注册索引函数。完整的网页登录封装会清理同用户旧号并请求重载整个渠道，因此此处在确认和保存之间检查既有账号。腾讯的数字验证走终端输入，每次扫码用单独的临时 Node 工作线程接收，结束即释放。升级腾讯插件时须复核内部函数和提示文本。
- 保留 OpenClaw 的 `per-account-channel-peer` 和 Mask 独立工作区。首次需要路由时，用原生配置变更接口仅补充 `bindings`，为微信渠道设置 `accountId: "*"` 的 Mask 回退规则。现有精确规则优先，依赖旧默认智能体的账号单独保留原归属。后续通过其他入口新增的微信也会匹配这条回退规则，除非另有更具体的路由。冲突或不具备安全热更新条件时停止。绑定配置与账号注册分步执行，已提交的路由不会因后续步骤失败自动删除。
- 原生路由生效后，以腾讯返回的账号和用户标识准备工作区。首条真实私聊由既有入站钩子校验原始发送者和上下文令牌，将同一目录挂入原生 Session。不会提前写入聊天记录或创建业务身份。
- 仅启动新号。接口内串行写入腾讯账号索引，禁止与外部扫码工具同时改写同一索引。未开启单独的 Gateway、端口或数据库。不要把 Gateway 管理端直接暴露给公网。

## 开发验证

`npm test` 包含本地 HTTP 流、并发扫码、验证码、异常、路由和首条私聊工作区测试。指定 `XMY_QR_ROUTING_SDK` 为已安装的 `plugin-sdk/routing.js`、`XMY_QR_TENCENT_DIST` 为腾讯插件的 `dist` 绝对路径，再运行 `node --test tests/qr-bind.test.mjs` 可使用实际路由和账号模块。测试仅写临时目录，不请求真实授权。真机验收需用未绑定微信，核对既有连接、新号消息与回复、工作区隔离。
