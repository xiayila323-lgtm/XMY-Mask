# Mask Skill 实机验证

验证时间为 2026-11-30。目标为当前 Windows 测试机上运行 OpenClaw 2026.11.8 的 `mask`。能力目录按名单解除后的实时 `skills.status` 记录。逐项分类见 [66 项能力清单](skill-audit.md)。

## 桌面私有会话

用经过现有 Gateway 验证的桌面所有者身份，建立一个私有验收会话。办公文件和流程图只使用验收样例。Knowledge 查阅使用此前经授权保存的验收记录。仓库记录结果和流程。

| 核验项 | 实际工具或文件证据 | 结论 |
| --- | --- | --- |
| `xmy-office` | `skills_read` 成功，`write` 生成 Markdown。本地复核文件有交付时间、未定审核人和待确认项 | 通过 |
| `diagram-maker` | `skills_read` 成功。生成的 Excalidraw JSON 解析正常，有三个流程节点和两条连线 | 通过 |
| `weather` | `skills_read` 成功。公开天气来源的两次 `web_fetch` 均被 DNS 解析的私有地址或特殊用途地址检查拦截 | Skill 可加载，实时报文未取得 |
| `knowledge-recall` | `skills_read` 成功。`knowledge_status` 返回 `private`，`knowledge_lookup` 命中既有验收记录 | 私有读回通过 |
| Skill Workshop 与 `skill-creator` | `skills_read` 成功。`skill_workshop list` 返回可读列表 | 列表可调用。本轮只读测试 |
| 原生 Automation | Gateway 的原生调度列表接口回应，`mask` 没有登记的作业。桌面工具目录没有 `automations` 的精确项目 | 调度服务可响应。作业授权、运行和取消仍待联调 |
| `xmy-professional` | `skills_read` 成功。桌面工具目录找不到 `xmy_mask_capabilities`、`xmy_mask_dispatch`，当前注册的 OPC 工具只读取指定文档 | 说明可读。公司授权能力和正式交付待业务插件及服务联调 |

## 微信来源与数据边界

- 渠道状态返回两个既有账号正在运行。实时元数据显示两条私聊对应不同账号和不同对端，其会话键各自独立，配置使用 `per-account-channel-peer`。
- 两条可见会话都归属 `main`，当前 `mask` 没有专用微信绑定。实机观察覆盖当前路由和私聊会话分区。微信上的 `mask` 长期记忆存取和跨主理人隔离需要在正式的测试路由验收。
- 把两个实际路由的渠道形状带入已安装的 OpenClaw 权限解析器，`mask` 的私有 Knowledge 和 Workshop 共六项权限在这两类微信来源及非授权桌面身份下均为零。被授权的桌面来源得到六项。该项使用当前配置与原生解析器复核工具边界。
- 核对前后 Gateway 进程与启动时间一致，健康检查返回 200。5 个微信授权文件的校验值一致，配置文件整体校验值也一致。

## 配置参考

[优先开放示例](../configs/mask-skills-reviewed.example.json) 列出五个优先复核的 Skill。示例仅展示 `mask` 的 Skill 字段。工具权限、桌面身份和微信路由由现有运行策略决定。示例作为仓库配置记录，现有运行环境继续使用当前设置。

普通文件、纪要和流程图保持工作区授权。天气来源需要先满足 Gateway 的网络检查。长期记忆、草稿和定时任务逐项按可信用户身份授权。企业 Skill 发布使用管理员审核后的版本。
