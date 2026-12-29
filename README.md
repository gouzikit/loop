<div align="center">

<h1><img src="docs/product/img/loop-icon.png" alt="回环图标" width="40" height="40" align="top">&nbsp;回环 · Loop</h1>

**本机优先的 Windows AI 编程与文档工作台：多账号独立出口、并行副本派单、逐行批注审阅与端到端加密手机接力。**

<p>
  <a href="https://github.com/gouzikit/loop/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/gouzikit/loop?style=social" /></a>
  <a href="https://github.com/gouzikit/loop/network/members"><img alt="GitHub Forks" src="https://img.shields.io/github/forks/gouzikit/loop?style=social" /></a>
  <a href="https://github.com/gouzikit/loop/releases/latest"><img alt="Latest Release" src="https://img.shields.io/github/v/release/gouzikit/loop?style=flat-square&color=10B981" /></a>
  <a href="LICENSE"><img alt="Apache-2.0" src="https://img.shields.io/badge/License-Apache--2.0-blue?style=flat-square" /></a>
  <img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%2F11%20x64-0078D4?style=flat-square" />
  <img alt="Zero Runtime Deps" src="https://img.shields.io/badge/Runtime%20Deps-0-1b7348?style=flat-square" />
</p>

<p>
  <b>简体中文</b> · <a href="README.en.md">English</a> ·
  <a href="docs/product/quickstart.md">三分钟上手</a> ·
  <a href="../../releases">下载安装包 (~28 MB)</a> ·
  <a href="https://github.com/gouzikit/loop/discussions">讨论区</a>
</p>

</div>

回环（Loop）调用你本机已有的 **Claude Code、Codex、Antigravity**，或直接填 **DeepSeek、智谱 GLM、Kimi 及任意 OpenAI 兼容接口的 API Key**。选任意文件夹就能开工（不要求 Git），改了什么先看 Diff 再合，不满意可按轮或按文件撤回。程序核心（`local/`、`remote/`）无 npm 运行时依赖，配系统自带 WebView2，安装包约 28 MB。

<p align="center"><b>官方推荐网关 · Gouzi API</b></p>

<p align="center">
  <a href="https://gouziapi.com">
    <img src="docs/product/img/gouziapi-banner-zh.png" width="760" alt="Gouzi API：原生多协议 AI 模型聚合网关" />
  </a>
</p>

<p><sub>作者自营的 <a href="https://gouziapi.com"><b>Gouzi API</b></a>（<code>gouziapi.com</code>）：硅谷直连多协议聚合网关，支持 Claude Code、Codex CLI、Cursor 与回环「按量 API / 自带 Key」模式。Anthropic、OpenAI、Gemini 走各自原生通道，透传提示词缓存与思考签名，双上游自动热备；开业汇率 <b>¥6.0 = $1.00</b>，¥6 起充无月费，支持支付宝直充。</sub></p>

<p align="center">
  <a href="#界面预览">界面预览</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#手机接力与隐私">手机接力与隐私</a> ·
  <a href="#-请作者喝杯咖啡">赞助支持</a> ·
  <a href="#code-signing-policy">签名与许可</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/product/img/review-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/product/img/review.png">
    <img src="docs/product/img/review.png" alt="回环工作台：文件树、双列行号语法高亮 Diff、逐行批注与批准合并（自适应明暗主题）" width="94%">
  </picture>
</p>

---

## 界面预览

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="docs/product/img/code-dark.png" width="100%" alt="Code 对话" />
      <br /><sub><b>Code 对话</b>：任意文件夹开聊，免 Git 自动存底</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/product/img/running.png" width="100%" alt="Flow 多单并行" />
      <br /><sub><b>Flow 并行派单</b>：每单独立副本，互不踩文件</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/product/img/annotate-dark.png" width="100%" alt="逐行批注返工" />
      <br /><sub><b>逐行批注返工</b>：点哪一行写批注，原位续改</sub>
    </td>
  </tr>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="docs/product/img/hero.png" width="100%" alt="完整流转演示" />
      <br /><sub><b>完整流转</b>：派单、审 Diff 到一键批准合并</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/product/img/tools.png" width="100%" alt="技能与工具" />
      <br /><sub><b>MCP 与 Skills</b>：按场景集中管理插件与技能</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/product/img/onboard.png" width="100%" alt="练习文件夹" />
      <br /><sub><b>零风险试用</b>：一键建练习文件夹跑通第一单</sub>
    </td>
  </tr>
</table>

<sub>截图由 <code>node tools/readme-shots.js</code> 在隔离环境使用虚构项目生成，不含真实账号和数据。</sub>

---

## 核心能力

- **多账号与多引擎调度**：接入本机 Claude Code、Codex、Antigravity 官方程序，或多账号按剩余额度自动挑号；也可以在「按量 API / 自带 Key」里接 DeepSeek、GLM、Kimi 或任意 OpenAI 兼容接口（可设单次金额上限）。凭据和 Key 只留在本地。
- **多账号独立出口与隔离登录**：每个账号可绑定独立出口代理或 **SSH 专线**（私钥走 Windows DPAPI 加密保存），支持单 AI 专用前置端口双跳向导、Windows 零调试通道隔离浏览器 OAuth 登录，以及经最小权限 SSH 调度海外 Linux `bwrap` 执行机；出口异常直接阻断，不静默降级。
- **免 Git 存底与副本审阅**：
  - **Code 对话**：选定任意文件夹直接开聊，改动前自动存底，支持按轮或按文件撤回，发现后续轮次改过同一文件会先拦下防覆盖。
  - **Flow 派单**：每单在独立副本里并发运行，完成后停在审阅态，支持逐行批注打回、批准合并及事后按文件撤销。
- **音视频固定配方与右侧实时预览**：处理视频时原片只读、成品输出到 `输出/<单号>/`，内置降噪、拼接、改尺寸、加字幕四套 `ffmpeg` 固定流程（不消耗 AI 额度）。窗口右侧可直接预览 Markdown、图片、HTML（支持自适应 / 375 / 1280 切换）和音视频。
- **手机端到端加密接力**：电脑扫码配对后，出门用手机浏览器即可看进度、审改动、叫停任务或批准检查命令；安卓 App 还可派单、续聊、批注打回与批准合并。

---

## 快速开始

### 安装包（Windows 10 / 11 64 位）

装在当前用户目录，不需要管理员权限：

1. 到 [Releases](../../releases) 下载 `Loop-Setup-<版本>.exe` 并运行（未签名说明见 [Code signing policy](#code-signing-policy)）。
2. 打开左下角 **「AI 账号」**，登录本机 Claude Code / Codex / Antigravity，或在「按量 API / 自带 Key」填入 API Key。
3. 选一个日常文件夹，或点 **「先拿练习文件夹试试」**，直接说需求即可。

详细图文步骤见 [三分钟上手](docs/product/quickstart.md)。

### 从源码运行

需要 [Node.js](https://nodejs.org/) **22.12+**（使用内置 `node:sqlite`）和 [Git for Windows](https://git-scm.com/download/win)，不需要 `npm install`：

```powershell
git clone https://github.com/gouzikit/loop.git
cd loop

# 用独立数据目录，避免和已安装的回环共用配置与端口
$env:VPSC_DATA = "$env:TEMP\loop-dev"
node local/server.js --loop --open
```

编译原生 WebView2 窗口壳、打安装包与跑测试见 [BUILDING.md](BUILDING.md)。

---

## 手机接力与隐私

在 **「设置 → 高级 → 手机接力」** 扫码配对。内容使用 **AES-256-GCM** 端到端加密，密钥留在二维码 `#` 之后不发给服务器；中转只转发密文且内存中最多保留 3 分钟，不写盘。免注册云端账号即可使用（最多配 3 部手机、有效期 30 天）。安卓端可下载 [loop-latest.apk](https://dl.dogclass.cn/loop/android/loop-latest.apk)（约 16 MB）或自行按 [product/mobile/README.md](product/mobile/README.md) 构建。

<details>
<summary><b>展开查看：浏览器扫码 vs 安卓 App 权限边界、云端服务与联网说明</b></summary>

#### 手机配对权限对照

| 操作 | 浏览器扫码 | 安卓 App 扫码 |
|---|:---:|:---:|
| 看进度、改动、图片/视频预览，中止或拒绝任务 | ✅ | ✅ |
| 在已允许目录派只读单，批准 `test` / `build` / `lint` / `typecheck` | ✅ | ✅ |
| 派写文件单、批准合并、批注返工、Code 续聊与撤回、日常命令审批 | 回电脑 | ✅ |
| 首次允许新文件夹、放宽权限档、撤销已合并 Flow 单、改账号/配对/高危操作 | 回电脑 | 回电脑 |

#### 客户端与可选云端、联网说明

- **客户端完全免费开源（Apache-2.0）**：本机用 Code / Flow 或接自己的远端执行机都不需要云端账号。可选云端服务（手机接力中转、云端账号、业务信号看板、飞书提醒）单独运营，代码不在本仓库。
- **所有外联均对应明确功能**：直连你选择的 AI 服务商、检查带签名的在线更新，以及按需下载 `ffmpeg`、语音模型、OpenCode，或你主动开启的 GitHub 同步与手机接力。登录凭据和 API Key 不会上传到回环云端。

</details>

---

## 配套项目与社区

- **[claude-defender](https://github.com/gouzikit/claude-defender)**：配套的多账号网络隔离 CLI & Agent Skill（独立 Clash 端口脚本、IPv4-Only 守卫、出口门禁与工作区沙箱），可直接对接回环槽位。
- **[LINUX DO](https://linux.do)**：感谢社区与佬友们的思路启发与持续反馈。
- **问题与贡献**：使用问题和建议请开 [Issue](../../issues/new/choose) 或去 [Discussions](https://github.com/gouzikit/loop/discussions)；安全漏洞见 [SECURITY.md](SECURITY.md)（不要开公开 Issue）；代码贡献见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## ☕ 请作者喝杯咖啡

项目由个人持续维护，如果回环帮到了你，欢迎通过爱发电请喝杯咖啡，或试试作者自营的 API 网关。

<table>
<tr>
<td align="center" width="50%">
<a href="https://afdian.com/a/gouzikit" target="_blank">
<img src="docs/product/img/afdian-button.png" width="260" alt="在爱发电支持 GouziKit" />
</a><br />
<b>爱发电 · <a href="https://afdian.com/a/gouzikit">afdian.com/a/gouzikit</a></b>
</td>
<td align="center" width="50%">
<a href="https://gouziapi.com" target="_blank">
<img src="docs/product/img/gouziapi-banner-zh.png" width="320" alt="Gouzi API" />
</a><br />
<b>作者中转站 · <a href="https://gouziapi.com">gouziapi.com</a></b>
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

**安装包目前还没有代码签名**，第一次运行时 Windows 可能会提示「未知发布者」。我们已经向 SignPath Foundation 申请免费的开源代码签名，正在等审核，批准后按下面的规则执行：

> Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).
>
> - Committers and reviewers: [gouzikit](https://github.com/gouzikit)
> - Approvers: [gouzikit](https://github.com/gouzikit)
> - Privacy policy: <https://loop.dogclass.cn/privacy>

Installers are **not signed yet**; the policy above takes effect once the application is approved. Every signing request will be approved manually, and only binaries built from this repository will be signed.

安装包由 [GitHub Actions](.github/workflows/windows.yml) 从本仓库源码构建并附带来源证明，可用 `gh attestation verify <安装包> -R gouzikit/loop` 核对（自 1.2.80 起）。

---

## 许可证

- 代码以 [Apache License 2.0](LICENSE) 发布。第三方组件、内置工具和模型出处与商标说明见 [NOTICE](NOTICE)。「回环」名称和图标不随 Apache-2.0 授出。
- 回环与 Anthropic、OpenAI、Google 无关联，相关名称和商标归各自所有者。
- 萌宠形象不在仓库和安装包内，开启时自动下载且不随 Apache-2.0 授出（授权见 [NOTICE](NOTICE) 第三节）；仓库仅含一个 Apache-2.0 占位形象。
