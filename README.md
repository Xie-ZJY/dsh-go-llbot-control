# dsh-go-llbot-control

在 [dsh-go](https://github.com/ccch1mneyyy/dsh-Go) 手机 App 里**起停 LLBot / LuckyLilliaBot** 的原生面板。

输入框上方点一下 `LLB`，用面板按钮启动 / 停止 / 重启、看 WebUI 与 OneBot 状态、扫码登录。
用的是 **direct 纯协议**：不装 QQ 客户端、不用 Xvfb、不用 root / chroot、不注入进程。

> 配套的 QQ + SnowLuma 版：[Xie-ZJY/dsh-go-qq-chain](https://github.com/Xie-ZJY/dsh-go-qq-chain)

## 需要什么

| 项 | 说明 |
|---|---|
| 手机 / 环境 | Android + dsh-go App；tawcroot 或带 dsh-go bridge 的 proot 环境（普通网页找不到原生桥，不会显示面板） |
| LLBot | 装到默认 `/root/workspace/llbot`（需有 `bin/llbot/llbot.js`）；测试版本 **9.0.13**。路径可用环境变量 `LLBOT_DIR` 改 |
| Node | dsh-go 引擎自带 Node 24（v24.22.3 测试） |
| 签名服务 | NTQQ 协议需要 **Auth Token**（[auth.luckylillia.com](https://auth.luckylillia.com)；或启动日志里提示的 `llbot.wumiao.wang`）。在 LLB WebUI 里填，或写到 `bin/llbot/data/plugin-data/@luckylillia-dev+plugin-nt-protocol/auth_token.txt` |
| QQ | 一个可登录的 QQ 小号。direct 模式有被风控的可能，别用主号 |

LLBot 本身不随身携带，按 [LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot) 的说明装好即可。

## 安装

```sh
git clone https://github.com/Xie-ZJY/dsh-go-llbot-control.git \
  ~/.dsh/dsh-go/plugins/local-llbot-control

dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-llbot-control
```

或者下载 [Release](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases) 里的 `plugin-only.zip`，解压到
`~/.dsh/dsh-go/plugins/local-llbot-control` 再执行 `dsh plugin --profile web add <那个目录>`。

装完后到 App 的「引擎」页**重启一次引擎**（加载 `lib/` 里的代码）。
之后改了 `lib/` 也要重启引擎才生效。卸载：

```sh
dsh plugin --profile web remove local-llbot-control
```

## 首次登录

1. 输入框上方点 `LLB`，主面板点「启动」，等 WebUI `5099` / OneBot `3001` 起来。
2. 打开「登录二维码」页，用手机 QQ 扫码；扫完在手机 QQ 上**确认新设备**。
3. 也可以点「存到 Download」，把二维码存成
   `/sdcard/Download/DSH-Go/llbot-login-qrcode.png` 再从相册选。
4. 登录成功后 LLB 会自动记住账号（`plugins.json` 的 `autoLoginUin` + `qq-session-*.json`），
   下次启动免扫码。要换号：停掉 → 删对应 `qq-session-*.json` 和 `autoLoginUin` → 重启扫码。

## 面板

| 面板 | 内容 |
|---|---|
| **LLB 通道** | 进程 pid、登录账号、WebUI、OneBot、二维码状态，一行建议；按钮：启动 / 停止 / 刷新 / 二维码 / 日志 / 复制 WebUI / 复制 OneBot |
| **登录二维码** | 显示扫码二维码（3 秒刷新）；刷新二维码 / 存到 Download |
| **LLB 日志** | 最近日志（过滤聊天内容、二维码 URL、验证链接，token 打码）；重启 / 刷新 |

入口：对话详情页「插件」页签、全部功能、聊天页「插件」弹层；输入框上方的 `LLB` 胶囊打开主面板。

## 路径

| 项 | 默认 |
|---|---|
| LLBot 目录 | `/root/workspace/llbot`（`LLBOT_DIR` 可改） |
| WebUI | `http://127.0.0.1:5099`（避开 DSH 的 3080） |
| OneBot 正向 WS | `ws://127.0.0.1:3001`，token 在 `data/instances/default/plugins.json` 里 |
| 插件状态 | `~/.dsh/llbot-control.json` |
| 控制台日志 | `<LLB>/bin/llbot/data/llbot-control.log` |

## 设计要点

- **状态以端口 + 会话文件为准**：纯 Node `net.connect` 探 WebUI / OneBot；账号从
  `qq-session-<uin>.json` 读，所以引擎重启后不会误报「未登录」。
- **3 秒 handler 上限**：启动 / 停止 / 重启都走 `pending`，`result` 只回 `toast` + `patch`
  （协议不允许 `pending.result` 里的 `refresh`，刷新全部靠 data 每 5 秒 emit）。
- **停止是三段式**：给 manager 发 SIGTERM 让它自己停实例 → 等最多 12 秒 →
  还活着才按进程组 / `llbot-core.js` 强杀。不用 `pkill -f`，避免连调用它的 shell 一起杀。
- **引擎退出后 LLB 继续跑**：stdout/stderr 重定向到 `data/llbot-control.log`，不走管道，
  父进程死了也不会 EPIPE。下次加载用 `~/.dsh/llbot-control.json` / LLB 的
  `data/state/manager.json` 把还在跑的进程接回来，状态就是「运行中」，可直接停止。
- **隐私**：面板日志过滤 `收到正向 Websocket 消息`、二维码登录 URL、验证链接，
  并把 `token` / `auth_token` / `access_token` 打码。源码里不含任何令牌。

## 排错

| 现象 | 处理 |
|---|---|
| 输入框上方看不到 `LLB` | 确认 `dsh plugin --profile web list` 里有它；在 App「引擎」页重启引擎；确认是本机 dsh-go bridge 环境 |
| 启动后一直「未起」 | 点「日志」看 `llbot-control.log`；常见是 LLB 目录不对或 `LLBOT_DIR` 没设 |
| 登录不了 | 看日志是否 `auth_token 未配置` / `校验失败`；按上面填 Token；检查 QQ 是否被风控 |
| 二维码过期 | 面板自动 3 秒刷新；也可点「刷新二维码」，或等 LLB 重新生成 |
| OneBot 3001 未起 | 等 QQ 登录成功；服务只在登录后开；还不行就点「重启」 |
| 重启引擎后显示运行中 | 这是有意保留的：LLB 继续跑，插件自动接管；要停就点「停止」 |
| 之前外部启动过 LLB | 同样能识别接管；日志面板会从 LLB 自己的日志文件兜底读取 |

## 已测环境

Redmi M332BF · Android 17 · arm64 · dsh-go 1.9.2（引擎 0.3.0-rc.1）· Node 24.22.3 ·
Ubuntu 24.04.5 proot · LLBot 9.0.13。

## License

MIT
