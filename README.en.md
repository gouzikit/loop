<div align="center">

<h1><img src="docs/product/img/loop-icon.png" alt="Loop icon" width="40" height="40" align="top">&nbsp;Loop · 回环</h1>

**Local-first Windows workbench for Claude Code, Codex, Antigravity, and OpenCode — per-account exit isolation, parallel diff review, and an E2E-encrypted phone relay.**

<p>
  <a href="https://github.com/gouzikit/loop/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/gouzikit/loop?style=social" /></a>
  <a href="https://github.com/gouzikit/loop/network/members"><img alt="GitHub Forks" src="https://img.shields.io/github/forks/gouzikit/loop?style=social" /></a>
  <a href="https://github.com/gouzikit/loop/releases/latest"><img alt="Latest Release" src="https://img.shields.io/github/v/release/gouzikit/loop?style=flat-square&color=10B981" /></a>
  <a href="LICENSE"><img alt="Apache-2.0" src="https://img.shields.io/badge/License-Apache--2.0-blue?style=flat-square" /></a>
  <img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%2F11%20x64-0078D4?style=flat-square" />
  <img alt="Zero Runtime Deps" src="https://img.shields.io/badge/Runtime%20Deps-0-1b7348?style=flat-square" />
</p>

<p>
  <a href="README.md">简体中文</a> · <b>English</b> ·
  <a href="docs/product/quickstart.en.md">Quickstart</a> ·
  <a href="../../releases">Download (~28 MB)</a> ·
  <a href="https://github.com/gouzikit/loop/discussions">Discussions</a>
</p>

</div>

Loop wraps the AI coding tools you already pay for (**Claude Code, Codex, Antigravity**) or runs **DeepSeek, GLM, Kimi, and any OpenAI-compatible API key** via OpenCode. Point it at any folder (Git is not required), review diffs with line comments before merging, and follow progress from your phone. The core (`local/`, `remote/`) has zero npm runtime dependencies and runs in Windows' built-in WebView2 shell (~28 MB installer).

> **Note**: The app UI is currently in Chinese. The [English quickstart](docs/product/quickstart.en.md#chinese-labels-you-will-need) includes a translation table for all UI labels.

<p align="center"><b>Official Recommended Gateway · Gouzi API</b></p>

<p align="center">
  <a href="https://gouziapi.com">
    <img src="docs/product/img/gouziapi-banner-en.png" width="760" alt="Gouzi API — Native Multi-Protocol AI Gateway" />
  </a>
</p>

<p><sub>Operated by the author: <a href="https://gouziapi.com"><b>Gouzi API</b></a> (<code>gouziapi.com</code>) — a Silicon Valley direct multi-protocol gateway for Claude Code, Codex CLI, Cursor, and Loop's bring-your-own-key mode. Dedicated native channels for Anthropic, OpenAI, and Gemini with full Prompt Caching and Thinking passthrough, dual-upstream failover, and pay-as-you-go launch pricing (<b>¥6.0 per $1.00</b>, no monthly subscription).</sub></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/product/img/review-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/product/img/review.png">
    <img src="docs/product/img/review.png" alt="Loop reviewing a job: file tree, syntax-highlighted diff, line comments, and merge button" width="94%">
  </picture>
</p>

---

## Highlights

- **Bring your own AI**: Connects local Claude Code, Codex, and Antigravity CLIs (with quota-aware multi-account rotation) or DeepSeek, GLM, Kimi, and custom OpenAI-compatible API keys with per-job spend caps. Credentials and keys stay on your machine.
- **Per-account exit isolation & SSH tunnels**: Bind each slot to a dedicated proxy or **SSH tunnel exit** (private keys stored with Windows DPAPI encryption), configure a single dedicated AI front-hop port, authenticate via zero-CDP isolated browser OAuth, and dispatch jobs to remote Linux `bwrap` VPS workers. Unreachable exits fail closed instead of falling back.
- **No-Git Code & Flow modes**:
  - **Code**: Chat directly against any folder with automatic pre-turn snapshots and conflict-aware per-turn / per-file undo.
  - **Flow**: Run parallel jobs in isolated copies, comment on specific diff lines to send work back, merge on approval, and undo merged jobs per file.
- **Media recipes & inline previews**: Source media stays read-only while outputs land in `输出/<job id>/`. Built-in `ffmpeg` recipes handle denoising, joining, resizing, and subtitles without spending AI quota. Preview Markdown, images, HTML, video, and audio right in the window.
- **E2E-encrypted phone relay**: Pair by QR code with no cloud account required (AES-256-GCM key stays in the `#` fragment; relay holds ciphertext in memory for at most 3 minutes). Browser pairing covers monitoring, stopping jobs, and read-only/check approvals; the [Android app](https://dl.dogclass.cn/loop/android/loop-latest.apk) (~16 MB) adds dispatching, follow-ups, line comments, and merge approvals.

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="docs/product/img/code-dark.png" width="100%" alt="Code chat" />
      <br /><sub><b>Code</b>: chat with any folder, undo by turn or file</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/product/img/running.png" width="100%" alt="Flow parallel jobs" />
      <br /><sub><b>Flow</b>: parallel jobs in isolated copies</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/product/img/annotate-dark.png" width="100%" alt="Line comments" />
      <br /><sub><b>Review</b>: comment on any line and send back</sub>
    </td>
  </tr>
</table>

---

## Install & Run

### Windows Installer (Windows 10 / 11 64-bit)

Installs per-user with no admin rights required:

1. Download `Loop-Setup-<version>.exe` from [Releases](../../releases) and run it (see [Code signing policy](#code-signing-policy)).
2. Open **AI 账号** (bottom left) to connect your local CLI accounts or API keys.
3. Pick any folder — or click **先拿练习文件夹试试** to try a practice folder first.

See [docs/product/quickstart.en.md](docs/product/quickstart.en.md) for the full walkthrough.

### Run from Source

Requires [Node.js](https://nodejs.org/) **22.12+** and [Git for Windows](https://git-scm.com/download/win) (no `npm install`):

```powershell
git clone https://github.com/gouzikit/loop.git
cd loop

# Separate data dir so dev runs don't share config/ports with an installed copy
$env:VPSC_DATA = "$env:TEMP\loop-dev"
node local/server.js --loop --open
```

See [BUILDING.md](BUILDING.md) (Chinese) to build the native WebView2 shell or installer.

---

## Privacy & Security Boundaries

- **By default there is no OS sandbox on Windows**, so local agents can read and write files on your machine. Loop prompts before the first job in a new folder; see [optional isolation settings](docs/product/quickstart.en.md#what-isolates-the-ai).
- Sign-ins and API keys stay local and are never uploaded to Loop's cloud. Prompts go directly to the AI provider you choose.
- Optional cloud services (phone relay, cloud account, telemetry board) are operated separately and not required for local Code/Flow or self-hosted remote VPS workers. See the [privacy policy](https://loop.dogclass.cn/privacy).

<details>
<summary><b>Phone relay permissions (Browser vs Android App)</b></summary>

| Action | Browser QR | Android App QR |
|---|:---:|:---:|
| View progress, diffs, previews; stop or reject a job | Yes | Yes |
| Start read-only jobs in allowed folders; approve `test` / `build` / `lint` / `typecheck` | Yes | Yes |
| Start file-editing jobs, merge, line comments, Code follow-ups & undo, everyday approvals | Computer only | Yes |
| Allow new folders, loosen permissions, undo merged Flow jobs, high-impact/account settings | Computer only | Computer only |

</details>

---

## Companion Tools & Contributing

- **[claude-defender](https://github.com/gouzikit/claude-defender)**: Zero-dependency multi-account isolation CLI & Agent Skill (Clash multi-port scripts, IPv4-only guard, Fail-Closed gate, workspace sandbox).
- Questions, bugs, and ideas: [Issues](../../issues/new/choose) or [Discussions](https://github.com/gouzikit/loop/discussions). Security issues: follow [SECURITY.md](SECURITY.md) (do not open a public issue). Code PRs: see [CONTRIBUTING.md](CONTRIBUTING.md).

---

## ☕ Support the Author

Maintained independently. Support on Afdian or try the author's API gateway:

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
<img src="docs/product/img/gouziapi-banner-en.png" width="320" alt="Gouzi API" />
</a><br />
<b>Author's Gateway · <a href="https://gouziapi.com">gouziapi.com</a></b>
</td>
</tr>
</table>

---

## ⭐ Star History

<a href="https://www.repostars.dev/?repos=gouzikit%2Floop&theme=ocean">
  <img alt="Star History Chart" src="https://www.repostars.dev/api/embed?repo=gouzikit/loop&theme=ocean" />
</a>

---

## Code signing policy

**Installers are not signed yet.** We have applied to SignPath Foundation for free open-source code signing and are waiting for the review. If it is approved, this policy applies:

> Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).
>
> - Committers and reviewers: [gouzikit](https://github.com/gouzikit)
> - Approvers: [gouzikit](https://github.com/gouzikit)
> - Privacy policy: <https://loop.dogclass.cn/privacy>

Every signing request will be approved manually, and only binaries built from this repository will be signed.

Since 1.2.80, installers are built from this repository by [GitHub Actions](.github/workflows/windows.yml) with build provenance:

```powershell
gh attestation verify <installer> -R gouzikit/loop
```

---

## License

Code is licensed under [Apache License 2.0](LICENSE). Third-party notices and trademark disclaimers are in [NOTICE](NOTICE). Loop is not affiliated with Anthropic, OpenAI, or Google.
