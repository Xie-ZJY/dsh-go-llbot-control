# 更新日志

[返回使用说明](README.md) · [下载最新版本](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases/latest)

日期按北京时间（UTC+8）记录。ZIP 用户升级时请覆盖整个插件目录，随后在 dsh-go 的「引擎」页重启引擎。

## [v0.4.2](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases/tag/v0.4.2) · 2026-12-30

[与 v0.4.1 比较](https://github.com/Xie-ZJY/dsh-go-llbot-control/compare/v0.4.1...v0.4.2)

- 控制台和诊断信息分别标注 LLBot 本体与控制插件版本，停机时也能查看。
- 插件文件更新后，如果加载的版本和磁盘版本不一致，控制台底部提示重启引擎。
- 继续使用单列原生布局，启停操作移到运行状态下方，QQ 和服务状态放在进程详情之前。

## [v0.4.1](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases/tag/v0.4.1) · 2026-12-30

[与 v0.4.0 比较](https://github.com/Xie-ZJY/dsh-go-llbot-control/compare/v0.4.0...v0.4.1)

### 界面调整

- 控制台恢复 v0.3.1 的单列样式。顶部显示运行状态和时长，进程、来源、登录、端口、二维码和版本直接列出，不用展开。
- 「启动、停止、重启、刷新」位置固定，不再随进程状态改变顺序。扫码和日志入口单独放在第二行。
- 移除自定义强调色、嵌套卡片和双栏大号指标，使用 dsh-go 默认控件。

### 保留与补充

- 保留等待二维码自动出现、登录后收起图片、错误和警告筛选。WebUI 和 OneBot 仍只显示状态与端口。
- 重写安装、升级和排错指南，安装包加入本更新日志。

## [v0.4.0](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases/tag/v0.4.0) · 2026-12-30

[与 v0.3.1 比较](https://github.com/Xie-ZJY/dsh-go-llbot-control/compare/v0.3.1...v0.4.0)

### 手机面板改版

- 控制台首次采用双栏状态卡，按状态显示操作，并将进程与版本收进折叠区。此布局已在 v0.4.1 调整。
- 取消复制 WebUI 和 OneBot 地址的操作，保留服务状态和端口。
- 登录页可以提前打开等码。没有二维码时不再显示空白图片，只有可扫码时才提供保存按钮。
- 日志改为最新在前，按级别和关键词标出错误、警告。支持原生选项卡的客户端可以单独查看这些记录。

## [v0.3.1](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases/tag/v0.3.1) · 2026-12-29

[与 v0.3.0 比较](https://github.com/Xie-ZJY/dsh-go-llbot-control/compare/v0.3.0...v0.3.1)

### 启停与刷新修复

- 根据 Node 实际执行的入口识别 LLBot。停止前重新检查入口、角色和启动时钟，减少把编辑器或其他脚本误认为 LLBot 的情况。
- 以本次启动的主控进程判断启动结果。旧实例的端口探测结果不再覆盖已重置的状态。
- 面板和状态条共用轮询，手动刷新等待探测结束后再更新。
- 修复中文日志在 UTF-8 字符中间分段时出现乱码的问题，补充短令牌和 JSON 字段的脱敏。
- 拆分进程、端口、运行信息和展示模块，新增可重复生成安装包的脚本。

## [v0.3.0](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases/tag/v0.3.0) · 2026-12-15

[与 v0.2.0 比较](https://github.com/Xie-ZJY/dsh-go-llbot-control/compare/v0.2.0...v0.3.0)

### 进程管理与诊断

- 通过 `/proc` 识别主控、管理器和实例，支持接管外部启动的进程、清理残留进程以及引擎重载后重新接管。
- 停止时先请求正常退出，超过等待时间后才强制结束仍在运行的目标进程。
- 输入框上方新增 LLB 状态条。日志面板支持复制诊断信息，并加强日志脱敏。
- 不再强制指定签名线路，改用 LLBot 配置。新增 16 项自动化测试。

## [v0.2.0](https://github.com/Xie-ZJY/dsh-go-llbot-control/releases/tag/v0.2.0) · 2026-12-14

[查看首版源码](https://github.com/Xie-ZJY/dsh-go-llbot-control/tree/v0.2.0)

### 首个公开版本

- 提供 LLB 胶囊、主面板、登录二维码和日志面板。
- 支持 direct 模式下的启动、停止和重启，通过端口、会话文件和日志判断状态。
- 引擎退出时保留 LLBot 后台进程；过滤常见聊天记录、登录链接和验证链接，并对令牌打码。
