# 原生 Mask 的实现与验收

## 源码与运行

- 角色文件及 `xmy-office`、`xmy-professional` 来自已安装的角色包。仓库同时收录 `xmy-dispatch`，供获授权的公司服务联调。
- `xmy-mask-opc-docs` 注册固定文档读取工具，目前的测试机共享 Gateway 使用此插件。
- `xmy-mask-native` 面向独立试点，使用可信的 OpenClaw 渠道身份和公司服务端判权。未配置服务时返回真实的未配置状态。
- 采集、脱敏和 SQLite 队列在原生插件内实现。获授权后可运行 `node scripts/sync-mask.mjs <运行配置路径>`，以服务端回执确认同步。运行配置、状态库和公司凭证由各环境保管。

## 微信隔离试点

依赖为 Node.js 24、PowerShell 7、OpenClaw `2026.11.8` 与微信插件 `2.4.10`。将原生运行与测试账号配置到各试点自己的运行目录。

```powershell
$runtime = Join-Path $env:LOCALAPPDATA 'XMY-Mask\runtime-2026.11.8'
npm install --prefix $runtime --save-exact --no-audit --no-fund --ignore-scripts openclaw@2026.11.8 @tencent-weixin/openclaw-weixin@2.4.10
./scripts/Mask-WeChat.ps1 -Pilot a -Action prepare
./scripts/Mask-WeChat.ps1 -Pilot a -Action validate
```

每位获批的测试者使用自己的专用账号。按 `login`、`enroll`、`validate`、`model-onboard` 和 `gateway` 完成试点联调。A 和 B 分别使用 19621、19741。实际接入及越权验证以目标环境的真实消息和服务端结果为准。

## 验收口径

- 单元测试覆盖微信上下文校验、公司 API 授权、变更回执、脱敏、持久化队列和 OPC 文档读取。
- 桌面 Knowledge 的验证记录见 [变更记录](../CHANGELOG.md)。目标环境验收通过后，才能据此判断该设备上的能力。
