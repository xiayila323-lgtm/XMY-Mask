---
name: xmy-dispatch
description: 多种工具都可能适用、工具名称或调用方式不明确时，按本轮目录选工具。闲聊和已有明确做法的任务跳过。
---

# 按需选择工具

先看本轮已有的工具名和技能名。能从现有材料回答就直接答。用户明确指定的工具优先，遵守本人授权与工作区边界。

- 已直接提供的工具按原名调用。延迟工具名称和参数明确时直接用 `dispatch_action`。外层 `id` 是目录中的工具名或工具 ID，业务参数放 `args`。例如读取已选文件，用 `{"id":"xmy_mask_office_read","args":{"id":"<候选的 readId>"}}`，看图才加 `question`。不预读其他工具。
- 只缺参数或目录返回 `instructionsHint` 时，用 `tool_describe` 查选中的一项。参数校验已返回说明就复用，缺少必要信息才问本人。
- 名称不明时，用 `tool_search` 按具体能力搜，先设 `limit` 为 1 或 2，没命中再扩大。多个独立检索用 `queries` 批量取摘要。不要逐个读完目录或照抄历史工具说明。
- 技能只读最贴合本次需求的一份，任务有新步骤再补读。用量追问先看已有回执，需要最新数据时查当前会话，分清单轮和累计，不把缓存读取当作新输入。

只问名单不派单。专业需求补齐关键条件后，用 `xmy_mask_capabilities` 的实际编号填 `xmy_mask_dispatch` 的 `args.capabilityId`，`query` 写清交付条件。默认直返，纯文字用 `delivery="text"`，明确要求另行加工才用 `delivery="compose"`。进度按已知状态答，不翻文件、查会话或重派。详见 `xmy-professional`。
