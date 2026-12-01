# 享梦游马斯克 · OpenClaw

`mask` 是享梦游面向主理人的综合智能体。普通办公、内容创作、文件与公开资料检索由 OpenClaw 的获授权工具处理。享梦游专业能力通过公司服务端判权，具体交付以实际回执为准。

| 内容 | 位置 |
| --- | --- |
| 角色、行为规则和能力边界 | [agent](agent) |
| 专属办公、专业需求和调度 Skill | [agent/skills](agent/skills) |
| 微信试点、桌面 Knowledge 与 MCP 配置模板 | [configs](configs) |
| 现有 OPC 文档读取插件、原生业务适配与采集插件 | [plugins](plugins) |
| 试点运维和同步脚本 | [scripts](scripts) |
| 开发进展和验收范围 | [实现与验收](docs/native-mask.md) · [变更记录](CHANGELOG.md) |
| 66 项 Skill 盘点、缺项与实测 | [能力清单](docs/skill-audit.md) · [验证记录](docs/skill-audit-validation.md) |
| 微信回复、主动提醒和异常处理 | [微信体验与验收](docs/mask-wechat-experience.md) |
| 多主理人 V1.0 现场核对 | [运行基线和验证范围](docs/multi-principal-v1-baseline.md) |

## 验证

使用 Node.js 24 或更新版本。测试使用临时队列和受控的接口返回。

```powershell
npm test
```

`xmy-mask-opc-docs` 是现在共享 Gateway 使用的 OPC 文档读取插件，只读取已指定的文档 URL。`xmy-mask-native` 提供单独试点的调用授权、业务适配、采集钩子和本地队列。公司服务的地址、凭证和生产授权由目标环境配置，见 [公司后台接口草案](docs/company-api.md)。

## 模板使用

- [桌面 Knowledge](configs/desktop-knowledge.example.json) 是 `mask` 的工具权限片段。前提是 Gateway 已选择 `knowledge` 记忆引擎。将 `__DESKTOP_PROFILE_ID__` 替换为 Gateway 确认的桌面身份，按字段合并现有配置，并在真实会话验收权限和存取。
- 验收桌面长期偏好时，用 OpenClaw 桌面所有者的私聊确认 `knowledge_status` 返回 `scope: private`，然后用另一个所有者私聊查回。命令行调用可能落在会话分区，存入该分区的记录只随原会话可见。
- [MCP](configs/mcp.example.json) 是禁用的 HTTPS 示例。登记受支持的服务和准许的工具后，再按实际身份授权并联调。凭证由目标环境的密钥机制提供。
- [微信隔离试点](configs/openclaw.mask.json) 由 `scripts/Mask-WeChat.ps1` 用于建立独立测试状态。安装 [实机脚本所需依赖](docs/native-mask.md) 后，可在目标测试机用专用账号完成配置。

提交与推送要求见 [维护说明](AGENTS.md)。
