# 享梦游马斯克 · OpenClaw

`mask` 是享梦游面向主理人的综合智能体。普通办公、内容创作、文件与公开资料检索由 OpenClaw 的获授权工具处理。享梦游专业能力通过公司服务端判权，具体交付以实际回执为准。

| 内容 | 位置 |
| --- | --- |
| Mac mini 首次安装、版本更新与回退 | [运行机交接](docs/mac-mini.md) |
| 角色、行为规则和能力边界 | [agent](agent) |
| 专属办公、专业需求和调度 Skill | [agent/skills](agent/skills) |
| 微信办公文件制作、附件读取与交付 | [办公技能](agent/skills/xmy-office/SKILL.md) · [本地验证和运行依赖](#微信办公文件) |
| 无需登录 OPC 的个人经营导师和渠道销冠 | [使用与验收](docs/local-coaching.md) |
| 微信试点、桌面 Knowledge 与 MCP 配置模板 | [configs](configs) |
| 现有 OPC 文档读取插件、原生业务适配与采集插件 | [plugins](plugins) |
| 试点运维和同步脚本 | [scripts](scripts) |
| 开发进展和验收范围 | [实现与验收](docs/native-mask.md) · [变更记录](CHANGELOG.md) |
| 66 项 Skill 盘点、缺项与实测 | [能力清单](docs/skill-audit.md) · [验证记录](docs/skill-audit-validation.md) |
| 微信回复、主动提醒和异常处理 | [微信体验与验收](docs/mask-wechat-experience.md) |
| 微信扫码、原生路由和工作区 | [HTML 连接页与统一绑定接口](docs/wechat-bind.md) · [工作台手机号、绑定与对话回调](docs/wechat-bind.md#工作台后端取码) |
| 多主理人 V1.0 现场核对 | [运行基线和验证范围](docs/multi-principal-v1-baseline.md) |

## 验证

使用 Node.js 24 或更新版本。测试使用临时队列和受控的接口返回。

```powershell
npm ci --ignore-scripts
npm test
```

`xmy-mask-opc-docs` 是共享 Gateway 使用的 OPC 文档读取插件，只读取已指定的文档 URL。`xmy-mask-native` 在同一套 Gateway 上提供微信身份识别、个人数据隔离、业务适配和本地队列。公司服务的地址、凭证和生产授权由目标环境配置，见 [公司后台接口草案](docs/company-api.md)。

## 微信办公文件

腾讯官方微信私聊可直接说「按刚才数字人的活动方案做一份 PPT」。模型用 `xmy_mask_office_read` 查本人工作区、微信上传和各数字人的近期结果，按需阅读原件，再用 `xmy_mask_office` 生成文件，提交到原微信。读取已有本地文件不需要登录 OPC、安装桌面 Office 或启用主机命令。

单独发图或文件时，Mask 静默等待下一句需求。先发普通文字时，同一微信私聊通过 OpenClaw 原生队列收集连续消息，停顿 0.9 秒后处理，单个收集窗口最长 4.5 秒。生成期间收到补充，会拦下尚未发送的纯文字草稿，带上前面的需求和素材再处理，可能增加一次推理。以插件实际收到素材的时间为准。已提交的消息和文件不会撤回，已执行的操作不会回滚。命令、引用、语音和自带说明的附件保留原有处理方式。

- 独立版本目录保留根目录的 `package.json`、`package-lock.json` 和完整的 `plugins/xmy-mask-native`。运行机在该版本根目录执行 `npm ci --omit=dev --ignore-scripts`，使用 Node.js 24。不要在 OpenClaw 或腾讯插件的依赖目录里执行。插件加载路径指向这个版本的 `plugins/xmy-mask-native`，确保快照也能定位文档库和字体。更新共享角色和技能时按[目录映射](docs/mac-mini.md)处理。运行时不需要测试文件或接口文档。
- 经营导师与日常办公共用 `xmy-office`。Word、PPT、Excel 分别沿用 docx、PptxGenJS 和 ExcelJS。PDF 制作使用 pdfmake 处理表格、跨页表头和页码。插件负责确定本人工作区与原微信收件人，无需安装外部办公套件或运行导师专用脚本。
- 微信和桌面沿用 OpenClaw 的技能发现机制。共享技能通过 skills.load.extraDirs 追加。保留已有目录和原生技能，按需加载。能否执行还取决于运行机的系统、程序、凭证和当前权限。微信不开放宿主机管理权限。
- 独立图片使用 OpenClaw 原生识图。已能看清本轮图片时直接使用。只有占位符、追问旧图或要核对数字人海报时，按需读取对应原件。运行机需要可用的视觉模型或媒体理解服务。OpenClaw 2026.11.8 可在 agents.defaults.imageModel 指定已有视觉模型，或在 tools.media.models 配置支持 image 的服务。仅有文字识别服务时只能提取文字。验收时分别测试有文字的海报和没有文字的照片。
- 生成 PPTX、DOCX、XLSX、PDF、CSV、Markdown 和 TXT。文件另存到本人当前工作区。读取 DOCX 正文与表格、PPTX 逐页文字和图表缓存、XLSX 工作表原始值和已有公式缓存。日期和百分比可能显示为原始数值。未计算的公式标记为待计算。文档内嵌图片、批注、旧版二进制格式、加密文档及原稿排版复刻没有覆盖。PDF 读取继续用原生能力。
- 近期引用只存于进程内，按会话与本人身份核验。微信上传沿用腾讯暂存区。数字人正文和未下载候选与上传引用共用缓存，最多 2,048 条、1 小时，正文和链接合计约 1,600 万字符时淘汰较早引用。切换会话、插件重载或远端链接失效会影响临时引用。查看和发送按需下载并复用同一原件，未读未发的候选不会预下载。
- 每次列文件可重新找到本人工作区根目录内的办公文件，包括旧版已保存的数字人附件和 Mask 生成的成品，无需原有临时引用。每页 25 项，正文每段最多 12,000 个 UTF-16 单元。读取保留 25 MiB 文件和 32 MiB 解压 XML 边界。仅接受工具给出的编号，拒绝外部路径及链接文件。
- 工作台已绑定的微信私聊沿用[消息回调](docs/wechat-bind.md#mask-回调工作台)。用户原文与附件地址保持原格式。微信插件确认发送成功且能匹配本轮用量时，另外回传 Mask 的实际回复正文和输入、输出、总 token 数。
- 工作台后端可[解绑指定微信](docs/wechat-bind.md#工作台解绑微信)。保存绑定回调的机器人编号与事件编号。主理人解绑后用相同手机号从工作台重新扫码，绑定确认后恢复个人记忆和工作区。
- 本地验收分别用两个微信发各自的表格，检查输出数字、工作区和收件人。重新打开并编辑文件。确认切换身份无法读取或发送对方的附件。工具返回 `submitted` 只代表已提交，真机收件另验。发送未确认时不自动重发。

## 本机开发

本机开发使用现有 Gateway 和 `mask`。工具、Skill、插件、命令和审批使用安装版 OpenClaw 的原生策略。可选插件工具按需通过 `tools.alsoAllow` 注册。调整时先备份实际配置，再通过原生配置接口按字段更新。部署到生产前，单独制定并验证生产权限。

多主理人验证使用显式 `managedAccountIds`，每个主理人使用各自授权的微信账号。只配置 `identityFile` 时，原生工作区和跨会话召回仍继承原配置。当前独立记忆和应用层文件归属的验证范围有限，生产仍需验证原生宿主工具、会话与 Knowledge 的跨用户访问、旧绑定与受管绑定并存时的提醒，以及服务重启后的身份撤销。手机端四种办公文档的实传验收仍待完成。

## 配置参考

以下配置片段沿用原生权限。生产权限在部署时单独配置和验证。

- [桌面 Knowledge](configs/desktop-knowledge.example.json) 注册可选的原生 Knowledge 工具。Gateway 选择 `knowledge` 后，按字段合并到现有配置，并以当前操作者身份验收存取。
- 验收桌面长期偏好时，用 OpenClaw 桌面所有者的私聊确认 `knowledge_status` 返回 `scope: private`，然后用另一个所有者私聊查回。命令行调用可能落在会话分区，存入该分区的记录只随原会话可见。
- [MCP](configs/mcp.example.json) 是禁用的 HTTPS 示例。登记受支持的服务和准许的工具后，再按实际身份授权并联调。凭证由目标环境的密钥机制提供。
- [微信隔离试点](configs/openclaw.mask.json) 由 `scripts/Mask-WeChat.ps1` 用于建立独立测试状态。安装 [实机脚本所需依赖](docs/native-mask.md) 后，可在目标测试机用专用账号完成配置。
- [微信空闲会话](configs/mask-wechat-session.json) 按字段合并到 OpenClaw 运行配置，保留原有 `dmScope`。微信空闲超过 15 分钟后，下一条消息触发原生切换。运行中的任务由 OpenClaw 延后切换。2026.12.12 默认保留上段末尾最多 6 条用户和助手消息以及可能关联的工具结果。连续聊天不另设轮数限制。只有明确提到旧事时才按需检索本人记录。沿用原生记录保留策略和原个人工作区。

提交与推送要求见 [维护说明](AGENTS.md)。
