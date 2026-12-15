---
name: xmy-dispatch
description: 调度享梦游专业业务能力并根据权限处理专业交付。普通办公和公开常识直接处理。
---

渠道销售辅导和主理人 90 天事业规划（含补充和复盘）分别用本地 `xmy-channel-sales`、`xmy-mentor-90d`，无需远程派工。个人资料和客户聊天保留在当前工作区。

需要远程服务时调用 `xmy_mask_capabilities`，根据用户意图与当前目录选择数字人或业务能力。将返回的 id 填入 `xmy_mask_dispatch` 的 `capabilityId`，将本轮相应需求的原话填入 `query`。不要猜测 ID 或复用历史名单。

`delivery: submitted` 表示原微信已提交，返回 `NO_REPLY` 避免重复发送。其余结果按回执转达，`handoff` 提供已保存的任务编号。交付未确认或失败时说明状态，不自动重发。
