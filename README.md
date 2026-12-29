# LLBot 控制台 · dsh-go

在 [dsh-go](https://github.com/ccch1mneyyy/dsh-Go) 的聊天页启动、停止和重启 [LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot)（LLBot）。点输入框上方的 **LLB**，就能查看 QQ 登录状态、扫码登录和排查运行问题。

[下载插件 ZIP](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases/latest/download/plugin-only.zip) · [所有版本](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases) · [更新日志](CHANGELOG.md) · [反馈问题](https://github.com/Xie-ZJY/dsh-go-llbot-control/issues)

> **先装 LLBot，再装本插件。** 插件只管理手机本机已有的 LLBot，安装包不含机器人本体。使用 direct 纯协议模式，不需要在 Ubuntu 里安装桌面 QQ、Xvfb 或获取 Android Root 权限。

## 从哪里打开？

| 入口 | 能做什么 |
| --- | --- |
| **LLB 状态条 / 胶囊** | 在聊天页查看简要状态，点按进入控制台。 |
| **LLBot 控制台** | 运行状态下方直接启停、重启和刷新。中间查看 QQ 登录、WebUI 和 OneBot 状态，底部查看进程、启动来源和两个版本号。 |
| **登录二维码** | 可以先打开等码。生成后显示图片和保存按钮，登录后自动收起。 |
| **运行日志** | 最新记录在前，最多显示 16 条。可单独看错误和警告，或复制诊断信息。 |

三个面板也可以从对话详情页的「插件」页签或「全部功能」打开。界面支持中英文；不支持原生选项卡的旧客户端会把日志放在同一个列表里。

## 安装

以下命令在 **dsh-go 本机引擎的 Ubuntu 终端**执行，不在 Android 系统 Shell 中执行。需要带原生插件桥接的 dsh-go，以及可运行的 Node.js 环境。

### 1. 检查 LLBot

按 [LLBot 上游说明](https://github.com/LuckyLilliaDev/LuckyLilliaBot) 安装后，确认入口文件存在：

```sh
ls "${LLBOT_DIR:-/root/workspace/llbot}/bin/llbot/llbot.js"
```

如果安装在其他位置，请让启动 dsh-go 引擎的环境包含 `LLBOT_DIR`，值为包含 `bin` 的根目录。已运行的引擎不会读取另一个终端里临时设置的环境变量。

### 2. 安装插件（二选一）

**方式 A · Git，方便以后更新**

```sh
P="${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-llbot-control"
git clone https://github.com/Xie-ZJY/dsh-go-llbot-control.git "$P" &&
  dsh plugin --profile web add "$P"
```

**方式 B · 下载 ZIP**

从 [最新发布页](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases/latest) 下载附件 `plugin-only.zip`。假设文件保存在手机的 Download 目录：

```sh
P="${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-llbot-control"
mkdir -p "$P" &&
  python3 -m zipfile -e /sdcard/Download/plugin-only.zip "$P" &&
  dsh plugin --profile web add "$P"
```

也可以手动解压，确保 `package.json` 和 `lib/` 直接位于插件目录下，不要多套一层文件夹。安装后请保留该目录。

### 3. 重启引擎并登录

1. 在 dsh-go 的「引擎」页重启一次引擎。回到聊天页，点 **LLB → 启动**。
2. 等 WebUI 就绪。如果 LLBot 提示缺少签名服务的 Auth Token，在手机浏览器打开 `http://127.0.0.1:5099`，按 LLBot 的提示配置 [Auth Token](https://auth.luckylillia.com)。改过端口时以控制台显示为准。
3. 点 **扫码登录**，用手机 QQ 扫码并确认新设备。同一部手机操作时，可点 **保存二维码**，再从 QQ 扫一扫的相册入口选取图片。
4. 回到控制台，查看 **QQ 是否已登录** 和 **OneBot 是否在监听**。已有有效会话时，LLBot 可能自动登录，无需再次扫码。

**「运行中」只表示 LLBot 进程在运行。** WebUI 是管理页面，OneBot 是供其他程序连接的消息接口。控制台只显示两者的状态和端口，不会复制地址或跳转网页。首次登录不必等 OneBot 开始监听。

登录二维码仅供本人使用。保存到相册后请及时清理；下次是否免扫码取决于 LLBot 的会话状态和 QQ 的设备验证。

## 更新与卸载

Git 安装的用户可以在原目录更新：

```sh
P="${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-llbot-control"
git -C "$P" pull --ff-only
```

ZIP 安装的用户请将新版安装包**完整解压到原插件目录**，不要只替换入口文件。两种方式更新后都需要重启引擎。

卸载前，如果不希望 LLBot 继续运行，请先在控制台点 **停止**，再执行：

```sh
dsh plugin --profile web remove local-llbot-control
```

重启引擎或卸载插件不等于停止 LLBot。卸载插件也不会删除 LLBot 的账号会话和配置。

## 配置与文件位置

| 项目 | 默认值或说明 |
| --- | --- |
| LLBot 根目录 | `/root/workspace/llbot`，可通过 `LLBOT_DIR` 指定。 |
| WebUI | 插件启动时绑定 `127.0.0.1`，默认端口 `5099`，可通过 `LLBOT_WEBUI_PORT` 修改。 |
| OneBot | 从 `bin/llbot/data/instances/<实例名>/plugins.json` 读取。优先显示已启用的正向 WS，其次是 HTTP。`3001` 只是常见端口。 |
| 插件状态 | `~/.dsh/llbot-control.json`，记录根目录、进程号和启动时间等信息，不保存令牌。设置了 `DSH_HOME` 时以该目录为准。 |
| 控制台日志 | LLBot 根目录下的 `bin/llbot/data/llbot-control.log`。启动时若超过 2 MiB，旧日志会轮转为 `.1`。 |
| 手动保存的二维码 | `/sdcard/Download/DSH-Go/llbot-login-qrcode.png`。 |

插件优先使用状态文件中仍有效的 LLBot 目录，然后依次检查 `LLBOT_DIR`、默认目录、当前工作目录下的 `llbot` 和 `~/llbot`。签名线路由 LLBot 自身配置决定。

## 常见问题

**更新后版本号为什么没变？** 「LLBot 版本」来自机器人安装目录，与插件独立更新；「插件版本」才是本次加载的控制插件版本。LLBot 停止时也能查看两者。若提示「已安装新版本」，请在 dsh-go 的「引擎」页重启引擎，而不是点控制台的「重启」。如果只看到旧的「版本」一行，请先检查当前主机的插件目录并重启引擎。

**看不到 LLB 入口？** 运行 `dsh plugin --profile web list`，确认存在 `local-llbot-control`。再检查是否连接了安装插件的本机引擎，并从「全部功能」查找「LLBot 控制台」。

**显示「外部启动」或「残留进程」？** 插件会通过 `/proc` 识别当前安装目录的主控、管理器和实例。外部启动的进程也可能被接管。主控已退出但子进程还在时，先核对控制台「进程」一栏，再点「停止」清理。正常停止最多等待 30 秒，超时后才强制结束仍匹配的进程。

**WebUI 一直未就绪，或启动时提示端口占用？** 先看「运行日志 → 错误和警告」，检查是否已有 LLBot 或其他程序占用了对应端口。插件启动时会检查 WebUI 和已配置的 OneBot 端口。

**二维码过期、登录失败或 OneBot 未监听？** 先等 LLBot 生成新码。若日志提示验证失败，检查签名服务、Auth Token 和手机 QQ 的设备确认；已登录但 OneBot 仍未监听时，检查当前实例是否启用了正向 WS 或 HTTP。

**需要反馈？** 在「运行日志」点「复制诊断」，附上版本和复现步骤，提交到 [Issues](https://github.com/Xie-ZJY/dsh-go-llbot-control/issues)。日志会过滤常见聊天内容和令牌，但发出前请再检查账号、路径和隐私信息，不要上传登录二维码或会话文件。

## 开发与测试

在仓库根目录执行：

```sh
npm test
node "${DSH_HOME:-$HOME/.dsh}/skills/dsh-go-plugin/kit/bin/check.mjs" . --load --app 1.9.2
python3 scripts/package.py
```

- 自动测试使用临时目录和模拟 LLBot，不需要登录真实 QQ。原生检查器需安装 dsh-go 插件开发工具包，`--app` 可替换为目标客户端版本。
- [控制器](lib/controller.js) 负责启停与状态切换；[进程识别](lib/processes.js) 和 [端口探测](lib/endpoints.js) 负责判断运行状态。
- [原生布局](lib/panels.js)、[展示数据](lib/views.js) 和 [共享轮询](lib/feed.js) 分离，面板动作在 [插件入口](lib/index.js) 注册。
- [打包脚本](scripts/package.py) 使用 Python 3 生成 `plugin-only.zip`，包含插件、README、更新日志和许可证，不含测试或本地运行数据。

## 相关项目与许可

[dsh-go](https://github.com/ccch1mneyyy/dsh-Go) · [LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot) · [QQ + SnowLuma 版](https://github.com/Xie-ZJY/dsh-go-qq-chain)

[MIT](LICENSE) © Xie-ZJY
