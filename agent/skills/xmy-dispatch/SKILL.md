---
name: xmy-dispatch
description: 调度享梦游专业业务能力并根据权限处理专业交付。普通办公和公开常识直接处理。
---

当任务需要享梦游的内部数据、专业工具或正式业务交付时，调用 `xmy_mask_dispatch`，传入与当前任务相关的必要需求。返回 `completed` 时报告授权结果。返回 `miniapp` 时提供已保存的任务编号。返回 `denied` 或 `degraded` 时说明实际状态。返回 `openclaw` 时用当前会话的通用能力继续。
