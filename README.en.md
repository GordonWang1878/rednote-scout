<p align="center"><img src="build/social-preview.png" alt="Rednote Scout: Xiaohongshu notes to a Markdown knowledge base" width="720"></p>

<p align="center"><a href="README.md">简体中文</a> · <b>English</b></p>

# Rednote Scout

**Turn Xiaohongshu (小红书 / RedNote / XHS) notes into your own Markdown knowledge base.**

[![Release](https://img.shields.io/github/v/release/GordonWang1878/rednote-scout)](../../releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-macOS%20(Apple%20Silicon)-lightgrey)
![MCP](https://img.shields.io/badge/MCP-server%20included-8A2BE2)

Rednote Scout is a macOS app. You log in and browse Xiaohongshu with your own account in its built-in browser, and it **passively captures** the data the page loads anyway. It exports notes (text, tags, engagement counts, image links, comments, video transcripts) as Markdown with YAML frontmatter into a local Obsidian vault. You can also set up keyword or creator tasks that **run every day, unattended**. A command-line tool and an **MCP server** are included, so Claude Code and other AI tools can search, export and query notes directly.

[Features](#features) · [Use cases](#use-cases) · [Sample output](#sample-output) · [Install](#install) · [FAQ](#faq)

> **Note**: the app's interface and the scheduling guide are in Chinese.

> **Disclaimer**
> This project is for personal learning and research only. Xiaohongshu's user agreement restricts automated access. You alone are responsible for any consequences of using this tool, including but not limited to your account being restricted or banned, and compliance in how you use the data. Follow Xiaohongshu's terms and the laws where you live; do not use it for bulk commercial collection, reselling data, or infringing on others' rights.
> The tool does not forge request signatures and does not bypass login or captchas. It only reads data that the page you are logged into requests anyway, and by default keeps its pace close to a person browsing.

## Features

- **Export a single note**: open a note and click "导出" (Export) in the toolbar; it is written to the vault.
- **Batch tasks**: by **keyword**, **creator profile** or **list of links**, with:
  - search sort (general, latest, most liked, most commented, most collected) and publish time (last day, week, six months);
  - like / comment / collect thresholds, the most notes to export per run, and whether to include comments (top 20);
  - when a keyword runs dry under its sort, the same run automatically moves on to the next sort.
- **What is exported**: title, body, author, tags, likes / collects / comments / shares, publish time, IP location, image links; for videos, a transcript from the platform's subtitles or, when there are none, from local mlx-whisper.
- **De-duplication**: a note is never exported twice; notes already exported are tagged by later tasks instead of being opened again.
- **Unattended daily runs**: tasks run on a schedule, with the display off or the screen locked; network and page problems are retried and recovered automatically, and only risk-control events such as captchas or an expired login need a person. See the [scheduling guide](docs/调度说明.md) (Chinese).
- **CLI and MCP**: the `xhs` command, plus an MCP server for Claude Code and other AI tools (search, export, refresh counts, check tasks and status).

## Use cases

- **Topic and industry research**: collect the most-liked notes for a keyword every day; after a few weeks you have a searchable sample set you can count and compare.
- **Brand, competitor and sentiment tracking**: follow keywords or creators over time and refresh engagement counts to see how interest changes.
- **A knowledge base for LLMs**: clean Markdown with YAML frontmatter, ready for RAG, an LLM wiki or Obsidian plugins; or let Claude Code look things up and export them on demand through MCP.
- **Content ideas**: "last week + most liked" shows what is taking off; sorting by comments shows what people are discussing.
- **Research samples**: reproducible task settings, timestamped exports and a git commit for every run (follow the platform's terms and research ethics).
- **Backing up what you follow**: keep the creators and guides you care about as local files, safe from deletion.

## Sample output

Each note is one Markdown file (the content below is made up):

```markdown
---
source: xiaohongshu
note_id: "0123456789abcdef01234567"
type: normal
title: "周末露营装备清单｜新手照着买不踩坑"
author: "示例博主"
published_at: 2026-10-11T18:20:00+08:00
ip_location: "上海"
tags: ["露营", "露营装备", "周末去哪儿"]
likes: 1520
collects: 2310
comments: 87
shares: 64
tasks: ["露营"]
fetched_at: 2026-10-21T10:00:00+08:00
---

# 周末露营装备清单｜新手照着买不踩坑

第一次露营不用一步到位……

## 图片

![](https://…)

## 评论

- **示例用户**（👍 35）：帐篷选哪一款？
```

Files go to `raw/xhs/<task name>/` in the vault, and each run is one commit in the vault's git history.

## How it differs

- **No signatures, no direct API calls**: many scrapers reverse-engineer request signatures, which break whenever the site changes and are easier to detect. Here the real page makes its own requests and the app only reads the responses; scrolling and sorting use real mouse events.
- **Your own login**: scan the QR code to log in; the session stays on your Mac. No copying cookies around.
- **Built to run for months**: de-duplication, rate limits (by default at most 200 note pages and 300 list screens a day, 3–8 s between notes), automatic retries after network problems, and a pause plus notification on risk-control events.
- **Markdown first**: the result is plain Markdown in an ordinary folder. Open it with Obsidian, VS Code or anything else; nothing is locked in a database.

## How it works

- The app has a built-in browser window where you log in with your own Xiaohongshu account by scanning a QR code. The session is stored only on your Mac.
- It uses the browser's debugging protocol to **read** the requests the page itself sends and the responses it receives (search lists, note details, comments) and parses the data from them. It computes no signatures and sends no data requests of its own.
- Scrolling and sorting use real mouse events; the scripts that find page elements run in an **isolated world** that the page's own scripts cannot see.

## Requirements

- macOS on Apple Silicon (the installer is arm64; scheduled runs use launchd)
- git (every export is committed to the vault's own git repository)
- Optional: Python 3, `mlx-whisper`, `ffmpeg` (only needed for videos without platform subtitles)
- Optional: Obsidian (the vault is an ordinary Markdown folder; open it with anything)
- To run from source: Node.js 22.13 or later (24+ recommended; the database is Node's built-in `node:sqlite`). Not needed for the installer.

## Install

### Option 1: installer (recommended)

1. Download `Rednote-Scout-<version>-arm64.dmg` from [Releases](../../releases/latest) (for 0.1.0 the file is named `Rednote.Scout-0.1.0-arm64.dmg`), open it and drag **Rednote Scout** into Applications.
2. **macOS blocks it the first time**: the installer has no Apple Developer ID signature or notarization, so macOS says the developer cannot be verified or that the app is damaged. Any one of these fixes it:
   - in Applications, **right-click** Rednote Scout → Open → Open;
   - or open System Settings → Privacy & Security, find Rednote Scout near the bottom and click "Open Anyway";
   - or run `xattr -dr com.apple.quarantine "/Applications/Rednote Scout.app"` in Terminal.

   After that it opens like any other app.

**Command line**: the installer includes its own runtime; no Node needed. Add an alias to `~/.zshrc`:

```bash
alias xhs='ELECTRON_RUN_AS_NODE=1 "/Applications/Rednote Scout.app/Contents/MacOS/Rednote Scout" "/Applications/Rednote Scout.app/Contents/Resources/app/dist/src/client/cli.js"'
```

Then use the `xhs` commands below, for example `xhs mode scheduled` to install the scheduled service (it points at Rednote Scout in Applications).

**Local video transcription (optional)**: create a Python environment and put its path in the settings:

```bash
python3 -m venv ~/rednote-venv && ~/rednote-venv/bin/pip install mlx-whisper
brew install ffmpeg
```

Set `"pythonPath": "/Users/<your user name>/rednote-venv/bin/python"` in `~/Library/Application Support/RedNote/settings.json` (a full path; `~` does not work) and restart the app.

### Option 2: from source

```bash
git clone https://github.com/GordonWang1878/rednote-scout.git
cd rednote-scout
npm ci
npm run build

# optional: local video transcription
python3 -m venv .venv && .venv/bin/pip install mlx-whisper
brew install ffmpeg
```

## Getting started

1. Open Rednote Scout (`npm start` from source) and scan the QR code in the window to log in to Xiaohongshu (a secondary account is a good idea).
2. Open any note and click "导出" (Export) in the toolbar; check that a Markdown file appears in the vault (by default `~/Obsidian/RedNote/raw/xhs/manual/`).
3. Click "任务" (Tasks) in the toolbar, create a keyword task (start with 3–5 notes per run) and click "立即运行" (Run now) to try it.

To try it without touching your real data, use isolated mode: all data (login, settings, database, logs, vault) goes to the directory you name.

```bash
REDNOTE_USER_DATA=~/rednote-trial npm start
```

## Command line

```bash
xhs <command>     # installer: use the alias above; source: node dist/src/client/cli.js <command>, or npm link and then xhs
```

| Command | What it does |
|---|---|
| `xhs search <keyword> [--limit 20] [--min-likes N]` | Search and list notes that pass the thresholds |
| `xhs fetch <note link or note_id>` | Export one note |
| `xhs refresh <note_id...>` / `--task <task name>` | Refresh likes, comments and other counts of exported notes |
| `xhs status` | Current state: running, paused, today's quota, next run |
| `xhs tasks` / `xhs run <task_id>` | List tasks / run one now |
| `xhs runs [--days 7]` | Recent runs and daily quota use |
| `xhs resume` | Resume a network or timeout pause (captchas and logins must be handled in the window) |
| `xhs mode [resident\|scheduled\|off]` | Switch how the app runs (see the scheduling guide) |
| `xhs timezone [auto\|<zone name>]` | Time zone for tasks; follows the system by default |
| `xhs doctor` | Self-check before running unattended |

Queries such as `status`, `tasks` and `runs` never start the app; `search`, `fetch` and `refresh` start it if it is not running. Add `--json` for raw JSON.

## MCP (for AI tools)

The repository's `.mcp.json` registers an MCP server named `rednote` (`node dist/src/client/mcp.js`) with the tools `xhs_search`, `xhs_fetch`, `xhs_refresh`, `xhs_tasks`, `xhs_status` and `xhs_job` (results of background jobs). Approve it when you open this folder in Claude Code, then just ask, for example, "search Xiaohongshu for the most-liked notes about X and export the top 5".

## Where data lives

`~/Library/Application Support/RedNote/`:

- `settings.json`: settings (see below)
- `rednote.db`: tasks, de-duplication records, quotas, run history
- `logs/`: logs (one file per UTC date); screenshots from failed filter attempts are kept here too
- `Partitions/acct-default`: the Xiaohongshu login
- `token`, `port`: credentials and port of the local API (listens on 127.0.0.1 only)

Vault (default `~/Obsidian/RedNote`): the app writes only to `raw/xhs/<task name>/` and commits only `raw/`; your own folders such as `wiki/` are never touched.

Common settings:

| Key | Default | Meaning |
|---|---|---|
| `vaultPath` | `~/Obsidian/RedNote` | Vault location |
| `dailyDetailQuota` / `dailyListQuota` | 200 / 300 | Most note pages and list screens opened per day |
| `delayMinSec` / `delayMaxSec` | 3 / 8 | Random wait between notes (seconds) |
| `runMode` | `resident` | `resident` (always running) / `scheduled` (switch with `xhs mode`) |
| `timeZone` | `auto` | Time zone for tasks |
| `pythonPath` / `whisperModel` | the repo's `.venv` / whisper-large-v3-turbo | Local transcription |
| `sendEmailTool` / `notifyEmail` | empty | Command and recipient for pause notifications (see the scheduling guide) |

## Risk control and rate limits

- By default at most 200 note pages and 300 list screens a day, with a random 3–8 s between notes.
- On a captcha, expired login or rate limit, all tasks pause. The app **does not** solve captchas; handle it in the window and click Resume.
- Pauses for network outages, page timeouts or filters that did not apply need no one: they retry automatically after an hour (up to 3 times).

## FAQ

**Does it run on Windows or Linux?**
Only macOS on Apple Silicon for now. The app itself is Electron; the platform-specific parts are the scheduler (launchd) and video transcription (mlx-whisper).

**Do I need to log in? Can my account get banned?**
Yes, you log in with your own Xiaohongshu account (a secondary account is a good idea). The tool keeps its pace close to a person browsing and pauses for you on a captcha, but any automated access carries a risk of restrictions, and that risk is yours.

**Can it download videos?**
It exports the video link and a transcript (platform subtitles, or local mlx-whisper), not the video file. Images are kept as links too.

**Can it collect comments?**
Yes. Turn on comments in a task and each note includes its top 20.

**How much can it collect per day?**
By default up to 200 notes and 300 list screens a day. You can change that in the settings, but raising it is not recommended.

**How does it work with Claude Code?**
Open Claude Code in this repository, approve the `rednote` MCP server, and it can search, export, refresh counts and check task status; the exported Markdown also works as reference material for it.

## Development

```bash
npm test                # build and run all offline tests
npm run check:offline   # run local page scenarios with the real browser driver (no Xiaohongshu access)
npm run dist:mac        # package: .app, .dmg and .zip under release/ (ad-hoc signed, not notarized)
npm run deploy          # test, offline checks, package, then replace Rednote Scout in Applications (refuses while it runs; the previous build stays in release/previous/)
```

- Layers: `src/driver/` only opens pages and hands over raw responses; `src/core/` is pure logic (parsing, rendering, de-duplication, storage, scheduling); `src/main/` is the Electron main process; `src/client/` is the CLI and MCP.
- The page's `__INITIAL_STATE__` is parsed only with `src/core/jsliteral.ts`, never `eval` or `vm`.
- The samples in `tests/fixtures/xhs/` are anonymized: creator names, IDs, image links, titles, bodies, comments and subtitles are replaced with fake data; only the structure is real.
- When developing against the real site, go easy: wait a random 3–8 s between notes and never trigger captchas on purpose.

## License

[MIT](LICENSE)
