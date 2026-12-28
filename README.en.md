<div align="center">

<h1><img src="docs/product/img/loop-icon.png" alt="Loop icon" width="40" height="40" align="top">&nbsp;Loop · 回环</h1>

**A lightweight Windows workbench for the AI agents you already use. Point it at any folder, see every change, comment on any line, and roll back what you don't like.**

<p>
  <a href="https://github.com/gouzikit/loop/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/gouzikit/loop?style=social" /></a>
  <a href="https://github.com/gouzikit/loop/network/members"><img alt="GitHub Forks" src="https://img.shields.io/github/forks/gouzikit/loop?style=social" /></a>
  <img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%20%2F%2011%20(64--bit)-0078D4?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/License-Apache--2.0-blue?style=flat-square" />
  <img alt="Zero Runtime Deps" src="https://img.shields.io/badge/Runtime%20Dependencies-Zero%20npm-1b7348?style=flat-square" />
  <img alt="Installer" src="https://img.shields.io/badge/Installer-~28%20MB-b4552d?style=flat-square" />
</p>

[Quickstart and architecture](docs/product/quickstart.en.md) · [Download](../../releases) · [Run from source](#run-from-source) · [Phone relay](#phone-relay) · [Support](#-support-the-author) · [简体中文](README.md)

<p align="center"><b>Official Recommended Gateway · Gouzi API</b></p>

<p align="center">
  <a href="https://gouziapi.com">
    <img src="docs/product/img/gouziapi-banner-en.png" width="760" alt="Gouzi API — Native Multi-Protocol AI Gateway for Loop, Claude Code & Codex" />
  </a>
</p>

<p align="left"><sub>Maintained by the author: <a href="https://gouziapi.com"><b>Gouzi API</b></a> (<code>gouziapi.com</code>) — a Silicon Valley direct native multi-protocol gateway for Claude Code, Codex CLI, Cursor, and Loop's bring-your-own-key mode. Dedicated Anthropic, OpenAI, and Gemini channels with full Prompt Caching &amp; Thinking passthrough, dual-upstream automatic failover, and pay-as-you-go pricing (<b>¥6.0 per $1.00</b>, no monthly subscription).</sub></p>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/product/img/review-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/product/img/review.png">
  <img src="docs/product/img/review.png" alt="Loop reviewing a job: file tree, syntax-highlighted diff, line comments and a merge button" width="96%">
</picture>

</div>

> **The interface is in Chinese only for now.** The [quickstart](docs/product/quickstart.en.md#chinese-labels-you-will-need) lists the labels you need, with translations.

## What it does

- **Uses your own AI.** Claude Code, Codex and Antigravity through their official programs, or DeepSeek, GLM, Kimi and other OpenAI-compatible APIs with your own key. Loop does not sell model access.
- **Works in any folder.** Git is not required. There are two ways to work:
  - **Code** is a chat that edits the folder directly. Loop takes a snapshot first, so you can undo a turn or a single file. If a later turn touched the same file, Loop stops and tells you instead of overwriting the newer change.
  - **Flow** runs jobs in separate copies, several at a time. Nothing reaches your folder until you review the diff and approve it. You can comment on a line and send the job back, and undo a merge afterwards.
- **Handles video and audio.** In Flow, source media is set read-only and results go to `输出/<job id>/` (`输出` means "output"). Noise reduction, joining, resizing and subtitles have built-in `ffmpeg` recipes that use no AI quota unless you add extra instructions or the recipe fails.
- **Previews results in the window.** Markdown, images, HTML, video and audio.
- **Follows you to your phone.** Check progress and diffs over an end-to-end encrypted relay. See [what each kind of pairing allows](#phone-relay).
- **Stays small.** The core (`local/`, `remote/`) has no npm runtime dependencies, and the window uses the WebView2 runtime that comes with Windows.

| | |
|:-:|:-:|
| ![Several jobs running](docs/product/img/running.png)<br>**Flow**: jobs run side by side in their own copies | ![Line comments](docs/product/img/annotate.png)<br>**Review**: comment on a line and send it back |
| ![Code session](docs/product/img/code.png)<br>**Code**: chat with a folder, undo by turn or file | ![Skills and tools](docs/product/img/tools.png)<br>**Tools**: manage MCP servers and skills in one place |

## Install

You need 64-bit Windows 10 or 11. Loop installs for the current user and does not need administrator rights.

1. Download `Loop-Setup-<version>.exe` from [Releases](../../releases) and run it. The installer is [not code-signed yet](#code-signing-policy), so Windows may warn about an unknown publisher.
2. Open **AI 账号** (AI accounts) at the bottom left and connect a model.
3. Pick a folder, or click **先拿练习文件夹试试** to try a practice folder first.
4. Describe a small task in plain words.

The [quickstart](docs/product/quickstart.en.md) walks through each step.

## Run from source

Install [Node.js](https://nodejs.org/) 22.12 or newer and [Git for Windows](https://git-scm.com/download/win). There is no `npm install` step.

```powershell
git clone https://github.com/gouzikit/loop.git
cd loop

# A separate data folder keeps this apart from an installed copy of Loop
$env:VPSC_DATA = "$env:TEMP\loop-dev"
node local/server.js --loop --open
```

Without a compiled `product/window`, Loop opens in an Edge or Chrome app window instead. To build the native window or the installer, see [BUILDING.md](BUILDING.md) (in Chinese).

## Phone relay

On the computer, open **设置 → 高级 → 手机接力** (Settings → Advanced → Phone relay). There are two pairing buttons, and they grant different permissions:

| | Browser: **用手机扫码** | Android app: **用回环 App 扫码** |
|---|---|---|
| View progress, diffs and previews | Yes | Yes |
| Stop or reject a job | Yes | Yes |
| Start read-only jobs in folders you already allowed | Yes | Yes |
| Approve plain `test` / `build` / `lint` / `typecheck` commands | Yes | Yes |
| Start jobs that change files, merge, send back with comments | No | Yes |
| Continue Code sessions, undo a turn or file | No | Yes |
| Approve most other everyday commands, web and MCP tools | No | Yes |
| Allow a new folder, loosen permissions, undo a merged Flow job, approve high-impact commands, change accounts or pairing | On the computer only | On the computer only |

The browser gets fewer permissions because its page is served by the cloud. If that server were compromised, it could serve a page that misuses the phone's key. The app carries its own code and verifies the signature of any update. **[Download the Android app](https://dl.dogclass.cn/loop/android/loop-latest.apk)** (APK, about 16 MB), or build it yourself with [product/mobile/README.md](product/mobile/README.md) (in Chinese).

Messages are encrypted with AES-256-GCM. The key travels in the QR code, after the `#`, and is not sent to the relay. The relay forwards ciphertext and keeps it in memory for at most 3 minutes. You can pair up to 3 phones per computer, and each pairing lasts 30 days. No cloud account is needed, although signing in raises the buffer limit.

## Privacy and network access

- Sign-ins and API keys stay on your computer. They are not uploaded to Loop's cloud.
- Prompts and file contents go to the AI provider you choose, under that provider's terms.
- Loop checks for updates and verifies their signature before installing.
- Everything else connects when you use it: `ffmpeg`, OpenCode and speech model downloads, cloud speech recognition with your own key, GitHub, the plugin catalog, pet artwork, phone relay and the cloud account.
- The cloud service is optional, run by us, and not part of this repository. See the [privacy policy](https://loop.dogclass.cn/privacy).

**By default there is no sandbox on Windows, so an AI agent can read and write files on your computer.** Loop asks before the first job in a folder. The quickstart covers [the optional isolation setting](docs/product/quickstart.en.md#what-isolates-the-ai).

## ☕ Support the Author

If Loop helps your daily workflow, your support keeps development going ❤️

<table>
<tr>
<td align="center" width="50%">
<a href="https://afdian.com/a/gouzikit" target="_blank">
<img src="docs/product/img/afdian-button.png" width="260" alt="Support GouziKit on Afdian" />
</a><br />
<b>Afdian · <a href="https://afdian.com/a/gouzikit">afdian.com/a/gouzikit</a></b>
</td>
<td align="center" width="50%">
<a href="https://gouziapi.com" target="_blank">
<img src="docs/product/img/gouziapi-banner-en.png" width="320" alt="Gouzi API Native Multi-Protocol AI Gateway" />
</a><br />
<b>Try the Author's Gateway · <a href="https://gouziapi.com">gouziapi.com</a></b>
</td>
</tr>
</table>

## ⭐ Star History

<a href="https://www.repostars.dev/?repos=gouzikit%2Floop&theme=ocean">
  <img alt="Star History Chart" src="https://www.repostars.dev/api/embed?repo=gouzikit/loop&theme=ocean" />
</a>

## Contributing

- Questions, bugs and ideas: [Issues](../../issues/new/choose) or [Discussions](https://github.com/gouzikit/loop/discussions). English is welcome.
- Security problems: follow [SECURITY.md](SECURITY.md) and do not open a public issue.
- Code: read [CONTRIBUTING.md](CONTRIBUTING.md). This repository is synced from a development repository, so accepted pull requests are carried over there and ship with the next release.

## Code signing policy

**Installers are not signed yet.** We have applied to SignPath Foundation for free open-source code signing and are waiting for the review. If it is approved, this policy applies:

> Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).
>
> - Committers and reviewers: [gouzikit](https://github.com/gouzikit)
> - Approvers: [gouzikit](https://github.com/gouzikit)
> - Privacy policy: <https://loop.dogclass.cn/privacy>

Every signing request will be approved manually, and only binaries built from this repository will be signed.

Since 1.2.80, installers are built from this repository by [GitHub Actions](.github/workflows/windows.yml) with build provenance. To check one:

```powershell
gh attestation verify <installer> -R gouzikit/loop
```

## License

Code is released under the [Apache License 2.0](LICENSE). The Loop name and icon are not covered by it. Pet artwork is downloaded on demand and has its own terms. See [NOTICE](NOTICE) for third-party components and artwork credits.

Loop is not affiliated with Anthropic, OpenAI or Google. Product names and trademarks belong to their owners.
