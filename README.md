# dsh-go-llbot-control

在 [dsh-go](https://github.com/ccch1mneyyy/dsh-Go) 手机 App 里**可靠地启停 LLBot / LuckyLilliaBot** 的原生插件。

输入框上方有一个 `LLB` 状态条（点开主面板）和一个 `LLB` 胶囊；面板里可以启动 / 停止 / 重启、看进程树与端口、扫码登录、看脱敏日志、看 WebUI / OneBot 服务状态和复制诊断信息。
用的是 **direct 纯协议**：不装 QQ 客户端、不用 Xvfb、不用 root / chroot、不注入进程。

> 配套的 QQ + SnowLuma 版：[Xie-ZJY/dsh-go-qq-chain](https://github.com/Xie-ZJY/dsh-go-qq-chain)

## 需要什么

| 项 | 说明 |
|---|---|
| 手机 / 环境 | Android + dsh-go App；带 dsh-go bridge 的 proot 环境 |
| LLBot | 装到默认 `/root/workspace/llbot`（需有 `bin/llbot/llbot.js`）；测试版本 **9.0.13**。路径可用环境变量 `LLBOT_DIR` 改 |
| Node | dsh-go 引擎自带 Node 24（v24.22.3 测试） |
| 签名服务 | NTQQ 协议需要 **Auth Token**（[auth.luckylillia.com](https://auth.luckylillia.com) 或文档里的 auth 站）。在 LLBot WebUI 里填，或写到 `bin/llbot/data/plugin-data/@luckylillia-dev+plugin-nt-protocol/auth_token.txt` |
| QQ | 一个可登录的 QQ 小号。direct 模式有被风控的可能，别用主号 |

LLBot 本身不随身携带，按 [LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot) 的说明装好即可。

## 安装 / 升级

```sh
git clone https://github.com/Xie-ZJY/dsh-go-llbot-control.git \
  ~/.dsh/dsh-go/plugins/local-llbot-control

dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-llbot-control
```

也可以下载 [Release](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases) 里的 `plugin-only.zip`，解压到
`~/.dsh/dsh-go/plugins/local-llbot-control` 再执行 `dsh plugin --profile web add <那个目录>`。

装完后到 App 的「引擎」页**重启一次引擎**（加载 `lib/` 里的代码）。之后改了 `lib/` 也要重启引擎才生效。
卸载：

```sh
dsh plugin --profile web remove local-llbot-control
```

## 首次登录

1. 点输入框上方的 `LLB` 状态条或胶囊，主面板点「启动」，等 WebUI `5099` / OneBot `3001` 起来。
2. 打开「登录二维码」页，用手机 QQ 扫码；扫完在手机 QQ 上**确认新设备**。
3. 也可以点「存到 Download」，把二维码存成
   `/sdcard/Download/DSH-Go/llbot-login-qrcode.png` 再从相册选。
4. 登录成功后 LLBot 会自动记住账号（`plugins.json` 的 `autoLoginUin` + `qq-session-*.json`），
   下次启动免扫码。要换号：停掉 → 删对应 `qq-session-*.json` 和 `autoLoginUin` → 重启扫码。

> 签名线路不再由插件硬编码。插件启动 LLBot 时不再强制 `--ntqq-sign-cdn=china`，
> 线路交给 LLBot 自己的 `plugins.json` / WebUI 配置（未配置时用 LLBot 默认值）。
> 如果面板提示「Auth Token 校验失败，LLBot 会自动重试」，那是签名服务或网络临时不通，
> 等它自己重试即可，不必反复重启；也可以在 WebUI 里切换签名线路后再重启。

## 面板 / 入口

| 位置 | 内容 |
|---|---|
| **LLBot 控制台** | 并排显示 LLBot 与 QQ 状态，根据状态提供启停、重启、刷新、扫码和日志入口。WebUI / OneBot 只展示状态和端口，展开「运行详情」查看进程号、启动来源和版本。 |
| **登录二维码** | 等待时可先打开页面，二维码生成后自动显示。仅有码时提供保存，登录后自动收起图片。 |
| **运行日志** | 最近 16 条脱敏日志，最新在前。按常见日志级别与关键词标出错误和警告，可刷新、复制诊断或重启。 |
| **状态条** | 输入框上方一行 `LLB 运行中·已登录` / `LLB 待扫码` / `LLB 已停止` 等，点开主面板 |
| **胶囊** | 输入框上方 `LLB`，直接打开主面板 |

三个面板均可在对话详情页「插件」页签和全部功能打开，控制台也可从聊天页「插件」弹层进入。
支持 v2 的客户端可折叠运行详情、单独查看错误和警告；旧版自动改为平铺详情和单列日志。

## 路径

| 项 | 默认 |
|---|---|
| LLBot 目录 | `/root/workspace/llbot`（`LLBOT_DIR` 可改） |
| WebUI | `http://127.0.0.1:5099`（避开 DSH 的 3080；实际端口优先读 LLBot 进程环境 / 配置） |
| OneBot 正向 WS | `ws://127.0.0.1:3001`，端口从 `plugins.json` 读取，token 在同一个文件里 |
| 插件状态 | `~/.dsh/llbot-control.json`（只记录根目录、归属 pid / 启动时间，不存令牌） |
| 控制台日志 | `<LLB>/bin/llbot/data/llbot-control.log`（超过 2MB 轮转成 `.1`） |

## 设计要点（启动 / 停止为什么稳）

- **进程树按命令行 + 工作目录识别**：`llbot.js`（主控）→ `llbot-manager.js`（管理）→ `llbot-core.js`（实例）。
  只识别 Node 实际执行的入口，不把编辑器、预加载模块或其他脚本的参数算进去。忽略僵尸进程；
  发送信号前再次核对入口、角色和启动时钟。外部启动时建议使用 `node /绝对路径/llbot.js`，
  或进入 `bin/llbot` 后运行 `node llbot.js`。无法识别的 Node 参数会让插件放弃接管。
- **状态来自硬证据**：`/proc` 里的进程、WebSocket/HTTP 端口探测、LLBot 的日志与会话文件；
  不靠上一次点按的内存状态。引擎重启后新控制器会通过 `/proc` 和状态文件把还在跑的 LLBot 接回来。
- **停止是三段式**：先给主控发 `SIGTERM`，让它通知管理器优雅关实例、关 WebUI；
  等足 30 秒后才对仍然存在的进程逐个 `SIGKILL`。不用 `pkill -f`，不依赖进程组，也不碰别的目录的 LLBot。
- **可注入失败路径的自测**：`npm test` 用假 LLBot 覆盖了优雅停止、忽略 SIGTERM、主控被杀后残留管理器 / 实例、
  外部启动、并发启动、重启、端口占用、启动失败、引擎重载接管、二维码与日志脱敏等场景。
- **引擎退出后 LLBot 继续跑**：子进程 `detached` + `unref`，stdio 落到文件；父进程死了也不会 EPIPE。
  下次加载自动接管；要停就点「停止」。
- **3 秒 handler 上限**：启动 / 停止 / 重启都走 `pending`，`result` 只回 `toast` + `patch`；
  状态自动刷新，不依赖 pending 里的 `refresh`。
- **隐私**：面板日志按行过滤聊天内容（包括 Node 多行 JSON 的续行）、二维码登录 URL、验证链接，
  并把 `token` / `auth_token` / `access_token` / `Bearer` / 查询参数里的令牌打码。源码里不含任何令牌。

## 排错

| 现象 | 处理 |
|---|---|
| 输入框上方看不到 `LLB` | 确认 `dsh plugin --profile web list` 里有它；在 App「引擎」页重启引擎；确认是本机 dsh-go bridge 环境 |
| 启动后一直「未起」 | 点「日志」看 `llbot-control.log`；常见是 LLBot 目录不对或 `LLBOT_DIR` 没设、端口被占用 |
| 登录不了 / 一直重试 | 看日志是否 `auth_token 未配置` / `校验失败`；在 WebUI 填 Token 或切换签名线路；检查 QQ 是否被风控 |
| 二维码过期 | 面板自动刷新；也可点「刷新」，或等 LLBot 重新生成 |
| OneBot 3001 未起 | 等 QQ 登录成功；服务只在登录后开；还不行就点「重启」 |
| 重启引擎后显示运行中 | 这是有意保留的：LLBot 继续跑，插件自动接管；要停就点「停止」 |
| 之前外部启动过 LLBot | 同样能识别和接管；日志面板会从 LLBot 自己的日志文件兜底读取 |
| 「有残留进程」 | 主控已经不在了但管理器 / 实例还在，点「停止」会把它们清掉再启动 |

## 开发 / 测试

- `lib/controller.js`：启停互斥、进程归属、就绪等待与状态切换。
- `lib/processes.js`、`lib/endpoints.js`：进程表识别、信号复核、端口配置和探测。
- `lib/runtime-info.js`、`lib/logparse.js`：日志增量读取、登录状态、二维码和版本。
- `lib/index.js`、`lib/panels.js`、`lib/views.js`、`lib/feed.js`：动作注册、原生布局、双语展示、面板和状态条共享轮询。

测试使用临时目录里的假 LLBot，不需要 QQ 账号。打包需 Python 3，仅包含插件运行文件、说明和许可证。

```sh
npm test
node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load --app 1.9.2
python3 scripts/package.py
```

## 已测环境

Redmi M332BF · Android 17 · arm64 · dsh-go 1.9.2（引擎 0.3.0-rc.1）· Node 24.22.3 ·
Ubuntu 24.04.5 proot · LLBot 9.0.13。

## License

MIT
