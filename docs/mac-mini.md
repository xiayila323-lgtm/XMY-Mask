# Mac mini 安装与更新

适用于一台 Mac 上的一个 Mask 和多个独立微信私聊。首次交接的版本是 `v0.2.8`，插件是 `xmy-mask-native` 0.2.5。微信业务代码与开发分支的 `7f578d9` 相同。按指定版本安装，使用仓库内对应版本的说明。仓库默认分支和旧的双实例 PowerShell 试点脚本不用于这次安装。

## 先分清代码和用户数据

已有环境试用微信公共角色和主动提醒请先看下方本地更新步骤。经营导师与渠道销冠见[本地辅导更新与验收](local-coaching.md)。首次安装示例仍固定在 v0.2.8。

- GitHub 只提供程序、角色、Skill 和示例配置。用户授权、真实配置、知识库和数据库留在运行机。用有私有仓库读取权限的账号登录 GitHub，凭据通过本机工具输入。
- 先检查 Mac 的 OpenClaw 版本、当前用户、配置位置、已接入的微信和占用 18789、18790 的进程。若已有环境，先在本机备份并验证可恢复性，保留既有代理、路由和授权。不要覆盖整个配置、停用无关进程或让两台电脑同时轮询同一微信。
- Windows 仍在运行时，Mac 可以先安装程序和测试。用户决定切换之前，不从 Windows 抢接已有微信。首个测试账号可以是用户同意接入的另一个真实微信。

## 在 Mac 本地试用 0.2.12

1. 确认目标为 Mac 本地的测试实例。使用开发分支 `codex/mask-multi-principal-v1` 的指定提交，在独立版本目录核对根版本 0.2.12 和插件 0.2.9。保留本机配置、微信授权、数据库和个人目录。不要在云端执行这些操作。
2. 用已有的 OpenClaw 与腾讯组件路径运行下方带 `XMY_QR_ROUTING_SDK`、`XMY_QR_TENCENT_DIST` 的测试命令，另跑 `python3 -B tests/mentor_docx_test.py -v`。确认内部钩子可用、Mask 的 `contextInjection` 为默认的 `always`，微信的 `dmScope` 为 `per-account-channel-peer`。核对微信未获网关所有者或运维命令授权。
3. 备份原插件和微信公共目录。对比原公共角色和已有个人目录中同名的四份角色文件。如有自定义差异，先核对是否包含个人习惯，留在本人范围内处理。旧副本会保留，但更新后不再用作启动指令。
4. 先核对[提醒调度切换步骤](mask-wechat-experience.md#旧版切换与试点运维)。在测试实例更新整个 `plugins/xmy-mask-native` 及共享技能 `xmy-mentor-90d/references/plan.md`。按下方「配置 Mac」的映射更新 `publicWorkspace` 中的四份公共文件。保留其余共享技能、个人文件与已学技能，不把个人目录并入公共目录。沿用受支持的热加载方式。无法热加载就保留原实例及原有提醒调度，另约切换时间。
5. 验证已注册 `xmy-mask-wechat-public-role`。用已有微信和新扫码微信分别问「你是什么模型，顺便帮我写一条周末徒步邀约」。检查能自然带过自身型号、完成邀约，也能认真回答「两种公开模型怎么选」。一方明确要求记住个人格式偏好，换一轮核对，另一方不得带入。验证普通办公、文档回传、提醒、数字人以及拒绝系统管理的行为。

公共角色通过 OpenClaw 的 `agent:bootstrap` 每轮加载。在同一测试实例更新公共角色后，新老微信下一轮读同一份内容。个人经验通过 `xmy_mask_memory` 按本人要求保存，原生技能工坊仍可使用。没有从聊天自动改写公共角色、跨机器同步个人资料或自动发布企业技能的流程。

微信工具检查只覆盖原生钩子收到的调用。可编辑 Word 优先使用已授权的文档生成工具。备用生成器需要已配置的隔离环境提供 Python 3、技能文件和本人工作区。用微信收件后实际打开、编辑和保存文件来验收。原生管理指令、文件隔离、知识库和服务端额度授权仍需在目标环境核对。回退时恢复上一版插件、公共目录和原有提醒调度，不回滚个人数据。

## 安装指定版本

使用 Mac 原生架构的 Node.js 24.x（至少 24.16.0，原机 24.17.0）。在用户目录为每个版本保留独立的源码和依赖路径，运行数据另存。下例在新的空目录中使用，已存在的目录应先核对版本和本地改动。

```sh
umask 077
VERSION=v0.2.8
RELEASE="$HOME/XMY-Mask/releases/$VERSION"
RUNTIME="$HOME/XMY-Mask/runtime/2026.11.8-weixin-2.4.10"
git clone --branch "$VERSION" --single-branch https://github.com/xiayila323-lgtm/XMY-Mask.git "$RELEASE"
cd "$RELEASE" || exit 1
git rev-parse HEAD
mkdir -p "$RUNTIME"
npm install --prefix "$RUNTIME" --save-exact --no-fund --no-audit openclaw@2026.11.8 @tencent-weixin/openclaw-weixin@2.4.10
OC="$RUNTIME/node_modules/.bin/openclaw"
SDK="$RUNTIME/node_modules/openclaw/dist/plugin-sdk"
WX="$RUNTIME/node_modules/@tencent-weixin/openclaw-weixin"
XMY_QR_ROUTING_SDK="$SDK/routing.js" XMY_QR_TENCENT_DIST="$WX/dist" npm test
```

核对提交号和依赖版本。任何一步失败先处理错误。确认 SDK 目录内有 `routing.js`、`plugin-runtime.js` 和 `gateway-method-runtime.js`，腾讯包可以解析 `qrcode-terminal`。在启动前确认插件完整，保留仓库中的 `plugins/xmy-mask-native/weixin/` 与 `services/wechat-page/` 相对位置。不要复制 Windows 的 node_modules，也不要修改腾讯源码。

## 配置 Mac

使用 [Mac 配置片段](../configs/mask-macos.example.json)。先将 JSON 读为对象，再按字段合并到目标环境，数组中的原有项需要保留。配置和凭据放在源码目录之外。Gateway 和扫码页必须使用相同的 `OPENCLAW_STATE_DIR` 和 `OPENCLAW_CONFIG_PATH`。首次安装可选未占用的独立目录 `$HOME/.openclaw-mask` 和其中的 `openclaw.json`。路径均使用展开后的真实绝对路径。

| 占位符 | 在 Mac 本机填入 |
| --- | --- |
| `__STATE__`、`__RUNTIME__`、`__RELEASE__` | 分别为持久状态目录、上述依赖目录和当前版本目录 |
| `__LOCAL_GATEWAY_TOKEN__` | 沿用目标 Gateway 的本地认证。全新实例在本机生成高强度随机令牌。扫码服务需要可读的字符串令牌，配置文件仅限运行用户读取 |
| `__PAIRED_WECHAT_ACCOUNT_ID__` | 用下文所述真实账号数组替换整个 `managedAccountIds`，避免将占位符写入配置 |
| `__OPC_ORIGIN__`、`__OPC_COMPANY_ID__` | 从现有授权环境取得的服务地址、公司编号。缺少时暂不合并 `columbus` 对象，明确报告数字人待接入 |

1. **角色与 Skill**。在状态目录内单独建立 `workspace-mask` 和 `xmy-mask-runtime/public`。新安装的桌面工作区使用 `agent/` 的角色文件。微信公共目录只放 [微信角色](../configs/mask-wechat-role.md) 重命名为 `AGENTS.md`、`agent/` 中的 `SOUL.md`、`IDENTITY.md`、`CAPABILITIES.md`，以及一份 `agent/skills/`。通过 `skills.load.extraDirs` 共享这份技能。目录必须是真实目录，公共根目录不能混入 `BOOTSTRAP.md`、`.DS_Store`、`._*` 或个人资料。保留已存在的个人工作区。
2. **模型与知识库**。在 Mac 本地为 Mask 配置模型提供方，核实 `volcengine/deepseek-v4-1-flash-260910` 实际可用。若缺少模型、Knowledge 插件或知识库内容，分别报告。不要把本机已有的其他代理默认模型一起改掉。
3. **第一个微信**。当前插件在官方传输模式下需要非空的 `managedAccountIds`。已有有效配置就保留真实列表与更具体的账号路由。全新空环境先只加载官方腾讯渠道，暂不载入 Mask 插件配置。经用户同意，在 Mac 运行 `"$OC" channels login --channel openclaw-weixin` 用真实微信完成首次授权。从官方 `openclaw-weixin/accounts.json` 读取已确认归属的账号 ID，再合并 Mask 配置。不要编造测试 ID、主理人编号或填写空数组。示例通配路由仅用于本机专属 Mask 的微信入口，已有账号须保持原归属。
4. **个人数据**。保留 `identityFile` 的本机路径。已有业务身份快照按实际授权迁移，没有正式绑定时不编造绑定。官方微信普通私聊依靠真实入站和原生路由。不要复制一人的目录给另一个人。正式身份相关的主动提醒需单独验收。
5. **数字人**。沿用 `columbus` 配置项接入 OPC 动态目录，按原环境需要保留 `posterDns`。测试环境支持演示登录时才有自动续期。需要另行提供凭据时用运行机本地的 `XMY_MASK_OPC_TOKEN`，不要写入 Git 或发送到聊天。未配置时不得宣称数字人已可用。

## 验收和接管

先用 `"$OC" config validate --json` 检查解析后的配置，确保没有占位符。检查 18789 空闲后，全新环境可在前台运行 `"$OC" gateway run`。已有 Gateway 按现状处理，不启动第二个监听同一端口的进程。另一个终端用同一组环境变量在版本目录运行 `npm run wechat:page`。

- 检查本机 `http://127.0.0.1:18789/ready`、实际加载的插件路径、模型和微信状态。在 Mac 打开 [扫码页](http://127.0.0.1:18790/)，验证页面与预加载。后续账号使用[统一扫码流程](wechat-bind.md)。预加载成功不代表扫码成功。
- 用真实微信确认收发、独立工作区、记忆、文件回传、共享 Skill。第二个微信核对隔离。数字人需要在微信收到实际正文和原图后再记为通过。分别报告已完成和待验证项。
- 若需要保留 Windows 上的六个微信、聊天记录和记忆，单独安排切换。经用户确认旧端停止接收后，按 [OpenClaw 官方迁移说明](https://docs.openclaw.ai/install/migrating) 做一致备份，验证后加密传输并在 Mac 暂存检查。核对 `state/`、`agents/`、`credentials/`、`openclaw-weixin/`、`xmy-principals/`、`xmy-session-owners/`、`xmy-native-workspaces/`、工作区、附件和知识库。不要只复制正在使用的 SQLite 主文件或按散落文件重建账号索引。单独处理原配置中指向其他目录的资源。重定位 Windows 路径，保留真实身份与路由，验证给正确接收者送达。仅对确认失效的渠道重新授权。重新扫码本身不能恢复旧数据。

## 后续发布与回退

开发机完成测试与发布检查，推送开发分支和指定版本标签，交付标签及完整提交号。Mac 只取用户指定的版本，核对提交、版本差异和依赖。在新目录中测试并备份旧配置，保持持久数据位置不变。按实际差异切换插件路径、公共角色和共享 Skill，扫码页使用新版本目录。代码无变化的组件无需重复安装。优先用运行中的 OpenClaw 支持的热加载，若必须停机，先告诉用户影响并确认切换窗口。不要自动跟踪分支更新。

核实实际加载版本及上述微信验收。失败时切回上一版程序、扫码页和配置，保留期间新增的会话与授权。若新版本有数据库结构变更，先检查兼容性，不能直接用旧库覆盖新消息。
