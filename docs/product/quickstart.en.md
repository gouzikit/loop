# Loop quickstart

[简体中文](quickstart.md) · [README](../../README.en.md)

Loop runs on your own Windows computer. You describe a task, and it hands the work to an AI agent you are already signed in to. This page gets you through a first task, then explains how Loop works underneath.

- [Run your first task](#run-your-first-task)
- [Chinese labels you will need](#chinese-labels-you-will-need)
- [How it works](#how-it-works)

## Run your first task

### 1. Connect a model

Loop does not include a model. Open **AI 账号** (AI accounts) at the bottom left and set up one of these:

| You have | What to do |
|---|---|
| A Claude Code, Codex or Antigravity (反重力) account | Install the official program using the command on its card, then sign in when prompted |
| An API key for DeepSeek, GLM, Kimi or another OpenAI-compatible service | Install OpenCode from the same page and connect your key there. Then choose the model in **Flow → 新任务** (New task) |

After installing a program, click **装好了，重新检测** (Installed, check again).

**Stuck?** The install commands need Node.js, so install the LTS version from [nodejs.org](https://nodejs.org/) first. If Loop still can't find a program, expand **装好了还没检测到？** and choose **填写程序位置** to enter its full path.

### 2. Choose a folder

Click **选择文件夹** and pick any folder you work in. It does not have to be a Git repository. System locations such as the drive root, program folders and AppData are refused.

To try Loop without touching your own files, click **先拿练习文件夹试试**. Loop creates a `loop-playground` folder in your user directory with sample documents, a small script and two short videos.

### 3. Describe the task

Start with something small and read-only, for example:

> Don't change anything. List the documents in this folder and say what each one is for.

You can write in English; the reply language is up to the model.

Loop opens on the **Code** page. Use the switch at the top left to change between the two modes:

| | **Code** | **Flow** |
|---|---|---|
| Good for | Quick edits and questions | Bigger changes you want to check first |
| Where it works | Directly in your folder | In a separate copy |
| How you undo | By turn or by file, in **更改** (Changes) | Don't approve it, or undo after merging |
| Parallel work | Sessions on the same folder share its files | Several jobs side by side, each in its own copy |

The first Flow job in a folder asks whether AI may work on this computer. Check the folder shown, then choose **只允许这一次** (just this once) or **以后不用再问** (don't ask again). The second choice covers the whole folder, including its subprojects, and also applies to later jobs that change files.

### 4. Review the result

When a Flow job is ready, open it to see the diff. Click a line to comment on it, then click **带着批注返工** to send it back. When you are happy, click **批准并合并** to merge it into your folder.

If the job says **未自动检查**, no project tests were run. Check the result yourself before approving.

![Reviewing a job](img/review.png)

## Chinese labels you will need

The interface is in Chinese only for now.

| Label | Meaning |
|---|---|
| 新任务 | New task |
| 选择文件夹 | Choose folder |
| 先拿练习文件夹试试 | Try it with a practice folder |
| AI 账号 | AI accounts |
| 去 AI 账号安装或登录 | Install or sign in under AI accounts |
| 装好了，重新检测 | Installed, check again |
| 按量 API（自带 Key） | Pay-as-you-go API (your own key) |
| 技能与工具 | Skills and tools (MCP) |
| 模型 | Model |
| 只允许这一次 | Allow just this once |
| 以后不用再问 | Don't ask again |
| 更改 | Changes |
| 回到这里 | Go back to this point |
| 撤销 | Undo |
| 带着批注返工 | Send back with comments |
| 批准并合并 | Approve and merge |
| 设置 | Settings |
| 高级 | Advanced |
| 这台电脑 | This computer |
| 手机接力 | Phone relay |
| 用手机扫码 | Pair with a phone browser |
| 用回环 App 扫码 | Pair with the Loop Android app |
| 关于 | About |

## How it works

### The pieces

```mermaid
flowchart LR
  W["Window<br>(WebView2)"] --> S["Local server<br>(Node.js, 127.0.0.1)"]
  S --> C["Code and Flow logic"]
  C --> A["Claude Code / Codex /<br>Antigravity / OpenCode"]
  A --> F["Your folder<br>or a job's copy"]
  A --> P["Your AI provider"]
  S <-->|ciphertext| R["Cloud relay<br>(optional)"]
  R <-->|ciphertext| M["Your phone"]
```

| Path | Role |
|---|---|
| `product/launcher` | Starts the bundled Node.js with the local server |
| `product/window` | The desktop window, a small Rust and WebView2 shell |
| `local/` | Local server, interface, account handling, and the worker that runs jobs on this computer |
| `remote/` | Code sessions, Flow jobs, snapshots and phone relay. The name is historical: these also run on your computer |
| `product/mobile` | The Android app |

The local server listens on `127.0.0.1` only and checks the `Host` and `Origin` of requests, so other websites and devices can't call it. Settings and history are in `%APPDATA%\VPSCLoop`. The cloud relay is not part of this repository.

### Folder snapshots

Before AI changes anything in a Code session, Loop records the state of the folder. Where the record goes depends on the folder:

- **Git repositories:** a hidden ref, `refs/vpsc/code/<session>/<tag>`. Your branch, `HEAD` and staging area are left alone.
- **Ordinary folders:** a separate store at `<drive>:\.loop-store\<id>\`, on the same drive. If that drive can't be used, the store goes in Loop's data folder. Loop does not create a `.git` in your folder.

You can undo a whole turn or one file. If a later turn changed the same file, Loop stops and tells you first.

Snapshots are not a backup. Dependency and cache folders such as `node_modules` are skipped, large files may not be fully covered, and stores unused for 90 days are deleted. Process video and other large media in Flow.

### Flow jobs

1. Loop makes a copy of the folder for the job. On file systems that support it, unchanged files share disk space with the originals.
2. The AI works in the copy. If Loop finds suitable tests, it tries to run them.
3. You review the diff, comment or approve.
4. Only approval merges the changes into your folder. You can undo a merge later, for the whole job or for one file.

For media jobs, Loop sets the source files read-only through Windows permissions and writes results to `输出/<job id>/`.

### Engines and accounts

| Engine | How Loop runs it | Who bills you |
|---|---|---|
| Claude Code, Codex, Antigravity | The official program, with the sign-in on your computer | Your subscription or API account |
| DeepSeek, GLM, Kimi, OpenAI-compatible APIs | OpenCode, or a forwarder on your computer | The API provider |

If you have several accounts for one engine, Loop picks one by remaining quota and rests the ones that are used up. Per-job spending limits apply only to models that go through the local forwarder. For OpenCode's direct connections, check costs with your provider.

### What isolates the AI

By default, nothing does: an agent runs with your Windows account's permissions and can read and write your files. A Flow copy protects your folder from unreviewed merges, but it is not a security boundary.

For stronger separation of Flow jobs, go to **设置 → 这台电脑 → 更多节点设置** (Settings → This computer → More node settings). Under **执行者隔离** (agent isolation), choose **低权限账户** (low-privilege account) and run the setup, which needs administrator approval. Jobs then run as a separate Windows user that can't open your user folder, but they can still use the network and reach local ports. This does not cover Code sessions, and Antigravity jobs still run as you.

### Phone relay

- Each phone has its own 32-byte key. It is in the QR code link after the `#`, a part that browsers do not send to servers.
- Messages use AES-256-GCM, bound to the phone and the direction. Commands carry a timestamp and a one-time number, so old or repeated ones are dropped.
- The relay sees ciphertext and routing data, not your content. It keeps messages in memory for up to 3 minutes and does not write them to disk.
- The computer decides what a phone may do, based on how it was paired. The phone can't grant itself more.
- The browser version always uses the cloud relay. The Android app does too, unless you turn on **家里直连** (direct connection at home) in the phone relay settings. It then tries your local network first, then Tailscale, then the relay.

A phone paired through the browser can view work, stop it, start read-only jobs and approve basic checks. Its page comes from the cloud, so anything that changes files needs the Android app or the computer. The README has the [full permission table](../../README.en.md#phone-relay).

## Next steps

- **Split up a big task:** in a new Flow task, open the **模型** menu, find **或者交给主控** (or hand it to the coordinator) and choose Claude.
- **Leave jobs running:** Loop stops the computer from idle sleep while a job runs. Closing the lid or choosing sleep can still interrupt it.
- **Build from source:** see [BUILDING.md](../../BUILDING.md) (in Chinese).
- **Get help:** open an [issue](https://github.com/gouzikit/loop/issues/new/choose). English is welcome.
