<div align="center">

<h1><img src="docs/product/img/loop-icon.png" alt="回环图标" width="40" height="40" align="top">&nbsp;回环 · Loop</h1>

**用你自己的 AI 订阅或 API Key，在本机轻量工作台里处理代码、文档和音视频：改了什么都看得到，能逐行批注，不满意可以恢复原样；出门在外用手机扫码就能跟进，内容端到端加密。**

> **Loop (回环)** is a free, open-source Windows desktop workbench for the AI agents you already use (**Claude Code, Codex, Antigravity**, or **DeepSeek / GLM / Kimi** with your own API key). Pick **any folder** (Git not required), describe the task in plain words, review every change or media output before it lands, and follow jobs from your phone over an end-to-end encrypted relay. **[Read this in English →](README.en.md)**

<p>
  <a href="https://github.com/gouzikit/loop/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/gouzikit/loop?style=social" /></a>
  <a href="https://github.com/gouzikit/loop/network/members"><img alt="GitHub Forks" src="https://img.shields.io/github/forks/gouzikit/loop?style=social" /></a>
  <img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%20%2F%2011%20(64--bit)-0078D4?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/License-Apache--2.0-blue?style=flat-square" />
  <img alt="Zero Runtime Deps" src="https://img.shields.io/badge/Runtime%20Dependencies-Zero%20npm-1b7348?style=flat-square" />
  <img alt="Installer" src="https://img.shields.io/badge/Installer-~28%20MB-b4552d?style=flat-square" />
</p>

[三分钟上手 →](docs/product/quickstart.md) · [下载安装包](../../releases) · [从源码运行](#方式二从源码运行开发者) · [手机接力](#-手机接力与安全边界) · [赞赏支持](#-请作者喝杯咖啡) · [English](README.en.md)

<p align="center"><b>官方推荐网关 · Gouzi API</b></p>

<p align="center">
  <a href="https://gouziapi.com">
    <img src="docs/product/img/gouziapi-banner-zh.png" width="760" alt="Gouzi API：原生多协议 AI 模型聚合网关，开箱接入回环 Loop" />
  </a>
</p>

<p align="left"><sub>推荐作者自营的 <a href="https://gouziapi.com"><b>Gouzi API</b></a>（<code>gouziapi.com</code>）—— 硅谷直连原生多协议 AI 模型聚合网关，专为 Claude Code、Codex CLI、Cursor 与回环 Loop 按量接口打造。Anthropic、OpenAI、Gemini 严格拆分原生通道不降级转译，完整透传提示词缓存与思考签名，双上游自动热备熔断；开业特惠 <b>¥6.0 兑 $1.00</b>，¥6 起充无月费，支付宝官方直充，在回环「按量 API / 自带 Key」里填入 Base URL 与 Key 即可即刻开跑。</sub></p>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/product/img/review-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/product/img/review.png">
  <img src="docs/product/img/review.png" alt="回环工作台：三环审单卡、语法高亮 Diff、逐行批注与一键批准合并（自适应亮色 / 夜墨暗色）" width="96%">
</picture>

<sub>✨ <b>全新视觉升级（标准浅纸 / 夜墨分层双主题）</b>：状态扣环 · 三环审单卡 · 新旧双列行号与行内语法高亮 Diff · 逐行批注返工</sub>

</div>

---

## ✨ 界面一览：标准亮色 × 夜墨暗色 Diff 审阅

| ☀️ 标准浅纸 · 改动审阅 Diff | 🌙 夜墨分层 · 逐行批注与返工 |
| :---: | :---: |
| ![标准版改动审阅 Diff](docs/product/img/review.png)<br>**先看后合**：文件树 + 双列行号 + 行内语法高亮，满意再点「批准并合并」 | ![夜墨暗色版逐行批注 Diff](docs/product/img/annotate-dark.png)<br>**逐行批注返工**：点任意一行直接写批注，「带着批注返工」原位续改 |
| ![夜墨暗色版改动审阅 Diff](docs/product/img/review-dark.png)<br>**夜墨分层暗色 Diff**：长时间代码审阅不刺眼，高对比度语法色与增删区块 | ![夜墨暗色版 Code 会话](docs/product/img/code-dark.png)<br>**Code 对话（夜墨版）**：选任意文件夹开聊，免 Git 自动存底、按文件一键撤销 |

---

## 为什么做回环

很多桌面 AI 工作台默认你是全职工程师：先配好终端、Git worktree 和流水线才能用。回环想把「看得到、退得回、能并排跑、花得少」带到更日常的活上：

- **🤖 用你自己的 AI，不绑定一家**：Claude Code、Codex、反重力（Antigravity）都能接；没装这些也可以直接填 **DeepSeek、智谱 GLM、Kimi 或任意 OpenAI 兼容接口的 API Key**。登录凭据和 Key 只留在你的电脑上。
- **🛡️ 选任意文件夹就能开始，不用先建 Git 仓库**：
  - **Code 对话**：选好文件夹直接聊。普通文件夹开聊前自动存底，可以按轮、按文件撤回；后面几轮改过同一个文件时会先拦下，不会把新改动冲掉。不敢动自己的资料，可以点 **「先拿练习文件夹试试」**。
  - **Flow 派单**：每单在自己的副本里做，几单可以并排跑。大文件夹能认出是哪个子项目就自动拆单，认不准先问你。做完停在「等你批准」，可以点某一行写批注让它返工，批准了才合进你的文件夹；合错了也能撤销，可以只撤一个文件。
- **🎬 音视频：原片不动，常用操作不花 AI 额度**：处理视频素材时，原片由系统设成只读，成品单独放在 `输出/<单号>/`。内置 **降噪、拼接、改尺寸、加字幕** 四个固定做法（第一次用时自动下载 ffmpeg，并校验签名），能用固定做法完成的直接出片、不耗 AI 额度，有额外要求或做不好才交给 AI。窗口里可以原片、成品对照播放，点「接着做」把成品交给下一单。
- **👀 结果在窗口里直接看**：Markdown、图片（可缩放拖动）、HTML 都能在右侧预览，文件变了自动刷新。HTML 可以切 **自适应 / 手机 375 / 桌面 1280** 三种宽度，确认后还能在隔离框里试运行页面脚本。
- **📱 手机接力**：手机浏览器扫码就能看进度和改动、叫停任务、批准测试和构建这类检查；用安卓 App 配对，还能派单、在 Code 会话里接着问、写批注打回、批准合并。不注册云端账号也能用。
- **⚡ 轻**：程序本体（`local/`、`remote/`）没有 npm 运行时依赖，配 Windows 自带的 WebView2 窗口，安装包约 **28 MB**。有单在跑时不让电脑空闲睡着，跑完恢复。

---

## 看一眼

<table>
<tr>
<td width="42%" valign="top">

**想先随手试试？** 打开回环就是 **Code** 页。连上模型或填好 Key 后，可以先点 **「先拿练习文件夹试试」**：回环会建一个 `loop-playground`，里面有示例文档、一个小脚本和两段短视频。右侧「更改」栏里随时能按文件撤销。

**想看过每一行再合进去？** 切到 **Flow** 派单：几单各自在副本里跑，右边按文件看改动、逐行批注返工，满意了点「批准并合并」。

👉 [三分钟跑通第一单](docs/product/quickstart.md)

</td>
<td width="58%" valign="top">

![新任务和四步上手清单](docs/product/img/onboard.png)

</td>
</tr>
</table>

| | | |
|:-:|:-:|:-:|
| ![派单在跑](docs/product/img/running.png)<br>**几单并排跑**：每单在自己的副本里，互不踩文件 | ![逐行批注（亮色）](docs/product/img/annotate.png)<br>**逐行批注（亮色）**：点哪一行写哪一行，带着批注返工 | ![Code 会话（亮色）](docs/product/img/code.png)<br>**Code 会话（亮色）**：选个文件夹直接说，普通文件夹自动存底 |
| ![主控对话和跳点器](docs/product/img/chat-rail.png)<br>**主控拆单**：大事交给主控拆成几单，右侧细条跳到任一轮 | ![页内查找](docs/product/img/find.png)<br>**Ctrl+F**：在长对话里找，折起来的步骤也能找到 | ![技能与工具](docs/product/img/tools.png)<br>**技能与工具**：统一管理 MCP 插件和 Skills，可按场景找 |
| ![设置：跑单时不让电脑睡着](docs/product/img/settings.png)<br>**出门也接着跑**：有单在跑时不让电脑空闲睡着 | ![派一单、看改动、批准合并（动图）](docs/product/img/hero.png)<br>**完整流转演示**：从派单、看改动、批注返工到批准合并 | ![夜墨暗色版改动审阅 Diff](docs/product/img/review-dark.png)<br>**夜墨分层暗色**：自动跟随系统明暗主题切换 |

> 截图由 `node tools/readme-shots.js`（及 `--scheme dark`）在隔离环境里用虚构的示范项目生成，不含真实账号和数据。

---

## 快速开始

### 方式一：下载安装包（普通用户）

需要 **Windows 10 / 11（64 位）**。自带运行环境，装在当前用户下，**不要管理员权限**。

1. **安装**：到本仓库的 [Releases](../../releases) 下载 `Loop-Setup-<版本>.exe`，双击安装。签名情况见 [Code signing policy](#code-signing-policy)。
2. **连上模型**：打开左下角 **「AI 账号」**，二选一：
   - **订阅 / 官方命令行**：装好并登录 Claude Code、Codex 或反重力，卡片上有安装命令和登录指引；
   - **自带 API Key（按量计费）**：在 **「按量 API / 自带 Key」** 填 DeepSeek、智谱 GLM、Kimi 或自定义的 OpenAI 兼容接口，可以给每单设金额上限。
3. **选文件夹**：选平时要处理的文件夹（不用是 Git 仓库），或点 **「先拿练习文件夹试试」**。
4. **说一句话**：点一颗示范胶囊，或直接说，比如「先只看不改，整理这个文件夹里的文件说明」。

哪一步卡住了，看 [三分钟跑通第一单](docs/product/quickstart.md)。

### 方式二：从源码运行（开发者）

程序本体不用 `npm install`。本机装好 [Node.js](https://nodejs.org/)（**22.12 或更新**，读凭据库要用 `node:sqlite`）和 [Git for Windows](https://git-scm.com/download/win)：

```powershell
git clone https://github.com/gouzikit/loop.git
cd loop

# 建议用单独的数据目录，免得和已安装的回环共用配置和端口
$env:VPSC_DATA = "$env:TEMP\loop-dev"
node local/server.js --loop --open
```

- 编译过 `product/window` 时用原生 WebView2 窗口，否则改用 Edge / Chrome 的应用窗口，功能一样。
- 编译启动器和窗口壳、打安装包、跑测试，见 [BUILDING.md](BUILDING.md)。

---

## 能接哪些 AI

回环不卖模型，也不经手你的 AI 账号，只在你电脑上调用你自己的程序或 Key：

| 方式 | 支持 | 账号和费用 |
|---|---|---|
| **订阅 / 官方命令行** | Claude Code、Codex、反重力（Antigravity） | 用你本机登录好的官方程序；多个账号时按额度自动挑号，用满的先歇着 |
| **按量 API / 自带 Key** | DeepSeek、智谱 GLM、Kimi、自定义 OpenAI 兼容接口 | 经 OpenCode（第一次用时自动下载）或本机转发调用，费用由服务商按你的账号结算；可以给每单设金额上限 |

> 登录凭据和 API Key 都留在你的电脑上，**不会上传到回环云端**。

---

## 📱 手机接力与安全边界

在电脑上打开 **「设置 → 高级 → 手机接力」**。那里有两个配对按钮，能做的事不一样：

| | 浏览器：**「用手机扫码」** | 安卓 App：**「用回环 App 扫码」** |
|---|:---:|:---:|
| 看进度、改动和图片 / 视频预览 | ✅ | ✅ |
| 中止任务、拒绝 | ✅ | ✅ |
| 在已允许的文件夹里派只读单 | ✅ | ✅ |
| 批准 `test` / `build` / `lint` / `typecheck` 这类检查命令 | ✅ | ✅ |
| 派会改文件的单、批准合并、写批注打回、音视频单恢复原样 | 回电脑 | ✅ |
| 在 Code 会话里接着问、换模型、按轮 / 按文件撤回 | 回电脑 | ✅ |
| 批准其他大部分日常命令、网页和 MCP 工具 | 回电脑 | ✅ |
| 第一次允许一个新文件夹、放宽权限档、撤销已经合进去的 Flow 单 | 回电脑 | 回电脑 |
| 大范围删除、改敏感配置、对外发送这类高影响命令；改全局设置、AI 账号、配对和吊销手机 | 回电脑 | 回电脑 |

浏览器能做的少，是因为网页由云端下发：万一云端被攻破，换掉的网页可能冒用这台手机的密钥。App 的程序随安装包走，在线更新要验过签名才装。**[下载安卓 App](https://dl.dogclass.cn/loop/android/loop-latest.apk)**（APK，约 16 MB），想自己构建看 [product/mobile/README.md](product/mobile/README.md)。

- **端到端加密**：内容用 **AES-256-GCM** 加密，密钥放在二维码链接的 `#` 后面，只在电脑和手机之间，不发给服务器。云端只转发密文，在内存里最多留 3 分钟，不写盘。
- **默认走官方中转，免登录也能用，但有上限**：每台电脑最多配 3 部手机，手机凭据 30 天有效；免登录时每部手机约 1 MiB 缓冲，登录云端账号后约 2 MiB，领取和收发都有频率限制。中转地址在 **「设置 → 高级 → 云端账号」**（先退出云端账号才能改）。
- **手机提醒（可选）**：开启后，有单子等你批准、做完或出错时手机会弹提醒。提醒里只有这三类的数量，不含任务标题和文件内容；经谷歌 / 苹果 / Mozilla / 微软的推送服务发出。

---

## 和云端服务的关系

- **客户端免费、开源**（Apache-2.0）。只在本机用 Code / Flow，或接你自己的服务器和执行机，都不需要云端账号。
- **云端服务是可选的**，由我们单独运营，代码不在本仓库里：手机接力中转、云端账号（邮箱验证码登录）、业务信号（把你线上产品的报错收成看板上的单子）、飞书提醒等。业务信号有免费额度，以登录后显示的为准。
- 云端会收什么、存多久，见官网发布的隐私政策和用户协议。

---

## 回环会连哪些网络

回环不会在后台偷偷上传你的代码或对话，每个外联都对应一个功能：

1. **AI 服务商**：你选的官方程序或按量 API 直连各自的服务商。
2. **在线更新**：装好的回环定期检查新版本，更新包验过签名才安装。
3. **你用到时才连**：第一次下载 ffmpeg；第一次下载语音识别模型（GitHub / Hugging Face 镜像）和语音运行库（npm 镜像）；云端语音识别（用你自己的阿里云百炼 Key）；第一次下载 OpenCode；GitHub 连接、插件目录同步、手机接力和云端账号。

---

## Loop in Brief

**Loop (回环)** is a free, open-source Windows desktop workbench. The core (`local/`, `remote/`) has zero npm runtime dependencies and runs in a native WebView2 shell (~28 MB installer). It combines **Code** (chat-driven edits with automatic snapshots and conflict-aware per-turn / per-file rewind) and **Flow** (parallel jobs in isolated copies, line-by-line review comments, and fixed `ffmpeg` recipes for media) for Claude Code, Codex, Antigravity, OpenCode and your own OpenAI-compatible API keys, plus an end-to-end encrypted phone relay. The UI is in Chinese; see the [English README](README.en.md) and the [quickstart with architecture notes](docs/product/quickstart.en.md).

---

## 参与和反馈

- 使用问题、bug、功能建议：开 [Issue](../../issues/new/choose) 或到 [Discussions](https://github.com/gouzikit/loop/discussions) 交流。
- 安全漏洞：请看 [SECURITY.md](SECURITY.md)，**不要**开公开 Issue。
- 贡献代码：请看 [CONTRIBUTING.md](CONTRIBUTING.md)。本仓库是发版时从开发仓库同步出来的，PR 会被搬回开发仓库，随下一版发出。

---

## 🐾 配套工具与更多开源项目（GouziKit）

- 🛡️ **[claude-defender](https://github.com/gouzikit/claude-defender)**（[在线体验](https://gouzikit.github.io/claude-defender/)）：回环推荐的 **多账号网络隔离工具 & Agent Skill** —— 一键生成 Clash 多端口静态 ISP / 双跳白名单脚本、远端 IPv6 守卫与按套餐自动分配白名单，直接对接回环的多槽位代理。
- 🌐 **[LINUX DO 社区](https://linux.do)**：真诚开放的技术交流社区，感谢社区与佬友们的思路启发与持续反馈。
- ✨ 更多零废话 AI 编程效率工具持续更新于作者主页 👉 **[@gouzikit](https://github.com/gouzikit)**，欢迎点个 **Follow** 或 **Star**！

---

## Code signing policy

**安装包目前还没有代码签名**，第一次运行时 Windows 可能会提示「未知发布者」。我们已经向 SignPath Foundation 申请免费的开源代码签名，正在等审核，批准后按下面的规则执行：

> Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).
>
> - Committers and reviewers: [gouzikit](https://github.com/gouzikit)
> - Approvers: [gouzikit](https://github.com/gouzikit)
> - Privacy policy: <https://loop.dogclass.cn/privacy>

Installers are **not signed yet**; the policy above takes effect once the application is approved. Every signing request will be approved manually, and only binaries built from this repository will be signed.

安装包由 [GitHub Actions](.github/workflows/windows.yml) 从本仓库的源码打包，带 GitHub 来源证明，可以用 `gh attestation verify <安装包> -R gouzikit/loop` 核对（从 1.2.80 起）。

---

## ☕ 请作者喝杯咖啡

如果回环对你的日常工作有帮助，欢迎赞赏支持，你的每一份鼓励都是持续迭代的动力 ❤️

<table>
<tr>
<td align="center" width="50%">
<a href="https://afdian.com/a/gouzikit" target="_blank">
<img src="docs/product/img/afdian-button.png" width="260" alt="在爱发电支持 GouziKit" />
</a><br />
<b>爱发电（微信 / 支付宝）</b>
</td>
<td align="center" width="50%">
<a href="https://gouziapi.com" target="_blank">
<img src="docs/product/img/gouziapi-banner-zh.png" width="320" alt="Gouzi API 原生多协议 AI 网关" />
</a><br />
<b>使用作者中转站 · <a href="https://gouziapi.com">gouziapi.com</a></b>
</td>
</tr>
</table>

---

## ⭐ Star History

如果本项目对你有帮助，欢迎点一个 ⭐ Star，让更多人发现回环。

<a href="https://www.repostars.dev/?repos=gouzikit%2Floop&theme=ocean">
  <img alt="Star History Chart" src="https://www.repostars.dev/api/embed?repo=gouzikit/loop&theme=ocean" />
</a>

---

## 许可证

- 代码以 [Apache License 2.0](LICENSE) 发布。第三方组件、内置工具和模型的出处与协议，以及商标说明见 [NOTICE](NOTICE)。「回环」名称和图标不随 Apache-2.0 授出。
- 回环与 Anthropic、OpenAI、Google 无关联，相关产品名称和商标归各自所有者。
- 萌宠形象不在仓库和安装包里，打开萌宠时自动下载，**不随 Apache-2.0 授出**，各套的作者和授权见 [NOTICE](NOTICE) 第三节。它们是同人风格的原创形象；仓库里只带一个 Apache-2.0 的占位形象。
