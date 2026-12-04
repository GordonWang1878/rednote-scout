# Rednote Scout

小红书专用的 macOS 采集应用（Electron）。你在它的窗口里用自己的账号正常登录、浏览，它在旁边**被动截获**页面本来就会加载的数据，把帖子导出成带 frontmatter 的 Markdown，写进本地的 Obsidian vault；也可以按关键词或博主建任务，每天定时无人值守地采集。

> **免责声明**
> 本项目仅供个人学习和研究使用。小红书的用户协议对自动化访问有限制，使用本工具产生的一切后果（包括但不限于账号被限制、封禁，以及数据使用上的合规问题）由使用者自行承担。请遵守小红书的用户协议和你所在地的法律法规，不要用于批量商业采集、转售数据或侵犯他人权益。
> 本工具不伪造请求签名、不绕过登录或验证码，只读取你自己登录后页面本来就会请求到的数据，并默认把访问频率控制在接近人工浏览的水平。

## 它能做什么

- **单篇导出**：浏览到某篇帖子，点工具栏的「导出」，就写进 vault。
- **批量任务**：按**关键词**、**博主主页**或**链接清单**建任务，可以设置：
  - 搜索排序（综合、最新、最多点赞、最多评论、最多收藏）、发布时间（一天内、一周内、半年内）；
  - 点赞、评论、收藏门槛，每次最多导出多少篇，是否抓评论（前 20 条）。
- **导出内容**：标题、正文、作者、标签、点赞收藏评论分享数、发布时间、IP 属地、图片链接；视频帖还有文字稿：优先用平台字幕，没有的话可以用本地 mlx-whisper 转写。
- **去重**：同一篇不会重复导出；导出过的帖子会在之后的任务里打上标签，不会重新打开。
- **定时无人值守**：每天定时跑任务；熄屏、锁屏也能正常翻页；网络或页面出问题时会自己重试和恢复，只有遇到验证码、登录失效这类风控情况才需要人处理。详见 [调度说明](docs/调度说明.md)。
- **命令行和 MCP**：`xhs` 命令行，以及给 Claude Code 等 AI 工具用的 MCP 服务器（搜索、导出、刷新数据、查任务和状态）。

## 工作原理

- 应用内置一个浏览器窗口，你用自己的小红书账号扫码登录。登录态只保存在本机。
- 它通过浏览器调试协议**只读地**截获页面自己发出的请求和收到的响应（搜索列表、帖子详情、评论），从中解析数据。它不自己计算签名，也不发起页面以外的数据请求。
- 翻页、选排序用的是真实的鼠标滚动和点击；查找页面元素的脚本运行在**隔离环境**里，页面自己的脚本看不到。

## 环境要求

- macOS，Apple Silicon（安装包是 arm64；定时运行依赖 launchd）
- git（vault 里的每次导出都会提交到 vault 自己的 git 仓库）
- 可选：Python 3、`mlx-whisper`、`ffmpeg`（只有视频没有平台字幕时，才需要本地转写）
- 可选：Obsidian（vault 就是一个普通的 Markdown 文件夹，用什么打开都可以）
- 从源码运行时另需 Node.js 22.13 或更高（推荐 24 及以上；数据库用的是 Node 内置的 `node:sqlite`）；用安装包不需要

## 安装

### 方式一：安装包（推荐）

1. 在 [Releases](../../releases) 下载 `Rednote-Scout-<版本>-arm64.dmg`（0.1.0 的文件名是 `Rednote.Scout-0.1.0-arm64.dmg`），打开后把 **Rednote Scout** 拖进「应用程序」。
2. **第一次打开会被系统拦截**：安装包没有苹果开发者签名和公证，macOS 会提示「无法验证开发者」或「已损坏」。处理方法任选其一：
   - 在「应用程序」里**右键**点 Rednote Scout →「打开」→ 再点「打开」；
   - 或打开「系统设置 → 隐私与安全性」，在下方找到 Rednote Scout，点「仍要打开」；
   - 或在终端执行 `xattr -dr com.apple.quarantine "/Applications/Rednote Scout.app"`。

   之后就能像普通应用一样打开。

**命令行**：安装包自带运行环境，不需要另装 Node。在 `~/.zshrc` 里加一行别名：

```bash
alias xhs='ELECTRON_RUN_AS_NODE=1 "/Applications/Rednote Scout.app/Contents/MacOS/Rednote Scout" "/Applications/Rednote Scout.app/Contents/Resources/app/dist/src/client/cli.js"'
```

然后就可以用下文的 `xhs` 命令，例如 `xhs mode scheduled` 安装定时服务（会指向「应用程序」里的这个 Rednote Scout）。

**视频本地转写（可选）**：自己建一个 Python 环境，再把它的路径写进设置：

```bash
python3 -m venv ~/rednote-venv && ~/rednote-venv/bin/pip install mlx-whisper
brew install ffmpeg
```

在 `~/Library/Application Support/RedNote/settings.json` 里设置 `"pythonPath": "/Users/<你的用户名>/rednote-venv/bin/python"`（要写完整路径，不能用 `~`），重启应用。

### 方式二：从源码运行

```bash
git clone <本仓库地址> rednote-scout
cd rednote-scout
npm ci
npm run build

# 可选：视频本地转写
python3 -m venv .venv && .venv/bin/pip install mlx-whisper
brew install ffmpeg
```

## 第一次使用

1. 打开 Rednote Scout（从源码运行时是 `npm start`），在窗口里扫码登录小红书（建议用小号）。
2. 打开任意一篇帖子，点工具栏的「导出」，确认 vault 里出现了 Markdown（默认在 `~/Obsidian/RedNote/raw/xhs/manual/`）。
3. 点工具栏的「任务」，新建一个关键词任务（「每次最多导出」先设 3–5），点「立即运行」试一次。

想先试用、不影响正式数据，可以用隔离模式：所有数据（登录态、设置、数据库、日志、vault）都放到指定目录。

```bash
REDNOTE_USER_DATA=~/rednote-trial npm start
```

## 命令行

```bash
xhs <命令>     # 安装包：用上面的别名；源码：node dist/src/client/cli.js <命令>，或 npm link 后直接用 xhs
```

| 命令 | 作用 |
|---|---|
| `xhs search <关键词> [--limit 20] [--min-likes N]` | 搜索并返回符合门槛的帖子列表 |
| `xhs fetch <帖子链接或 note_id>` | 导出一篇帖子 |
| `xhs refresh <note_id...>` / `--task <任务名>` | 刷新已导出帖子的点赞、评论等数据 |
| `xhs status` | 当前状态：是否运行中、是否暂停、今日配额、下次运行时间 |
| `xhs tasks` / `xhs run <task_id>` | 查看任务 / 立即运行一个任务 |
| `xhs runs [--days 7]` | 最近的运行记录和每日配额 |
| `xhs resume` | 恢复网络、超时类暂停（验证码、登录等需要在窗口里处理） |
| `xhs mode [resident\|scheduled\|off]` | 切换运行方式（详见调度说明） |
| `xhs timezone [auto\|<时区名>]` | 任务时区：默认跟随系统 |
| `xhs doctor` | 无人值守前自检 |

`status`、`tasks`、`runs` 这类查询不会启动应用；`search`、`fetch`、`refresh` 会在应用没运行时自动启动它。加 `--json` 输出原始 JSON。

## MCP（给 AI 工具用）

仓库里的 `.mcp.json` 注册了名为 `rednote` 的 MCP 服务器（`node dist/src/client/mcp.js`），提供 `xhs_search`、`xhs_fetch`、`xhs_refresh`、`xhs_tasks`、`xhs_status` 和 `xhs_job`（查后台作业结果）。在 Claude Code 里打开本目录时批准启用即可。

## 数据放在哪里

`~/Library/Application Support/RedNote/`：

- `settings.json`：设置（见下表）
- `rednote.db`：任务、去重记录、配额、运行记录
- `logs/`：日志（按 UTC 日期分文件）；筛选失败时的截图也在这里
- `Partitions/acct-default`：小红书登录态
- `token`、`port`：本机接口的凭据和端口（只监听 127.0.0.1）

vault（默认 `~/Obsidian/RedNote`）：程序只写 `raw/xhs/<任务名>/`，并只提交 `raw/`；你自己的 `wiki/` 等目录不会被改动。

常用设置：

| 键 | 默认值 | 说明 |
|---|---|---|
| `vaultPath` | `~/Obsidian/RedNote` | vault 位置 |
| `dailyDetailQuota` / `dailyListQuota` | 200 / 300 | 每天最多打开多少次详情页、多少屏列表 |
| `delayMinSec` / `delayMaxSec` | 3 / 8 | 两篇详情之间的随机间隔（秒） |
| `runMode` | `resident` | `resident` 常驻 / `scheduled` 定时（用 `xhs mode` 切换） |
| `timeZone` | `auto` | 任务时区 |
| `pythonPath` / `whisperModel` | 仓库的 `.venv` / whisper-large-v3-turbo | 本地转写 |
| `sendEmailTool` / `notifyEmail` | 空 | 暂停时发通知的命令和收件人（见调度说明） |

## 风控与节流

- 默认每天最多 200 次详情、300 屏列表；每篇详情之间随机间隔 3–8 秒。
- 遇到验证码、登录失效、接口限流时，所有任务暂停；程序**不会**自动处理验证码，需要你在窗口里处理后点「恢复」。
- 网络中断、页面超时、筛选没生效这类暂停不需要人处理，会在 1 小时后自动重试（最多 3 次）。

## 开发

```bash
npm test                # 编译并运行全部离线测试
npm run check:offline   # 用真实浏览器驱动跑本地页面场景（不访问小红书）
npm run dist:mac        # 打包：release/ 下生成 .app、.dmg、.zip（ad-hoc 签名，未公证）
npm run deploy          # 测试、离线检查、打包，再替换「应用程序」里的 Rednote Scout（有实例在运行时拒绝，旧版留在 release/previous/）
```

- 分层：`src/driver/` 只负责打开页面、交出原始响应；`src/core/` 是纯逻辑（解析、渲染、去重、存储、调度）；`src/main/` 是 Electron 主进程；`src/client/` 是命令行和 MCP。
- 解析页面里的 `__INITIAL_STATE__` 只用 `src/core/jsliteral.ts`，不用 `eval` 或 `vm`。
- `tests/fixtures/xhs/` 里的样本已匿名化：博主昵称、ID、图片链接、标题、正文、评论和字幕都替换成了假数据，只保留数据结构。
- 开发时访问真站请克制：每篇详情之间随机间隔 3–8 秒，不要主动触发验证码。

## 许可证

[MIT](LICENSE)
