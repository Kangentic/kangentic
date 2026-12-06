<!-- readme-translation source-blob=873fa7fd14c4ff954f602df4b28b0f7add338476 -->
> 本文是 [README.md](../README.md) 在 `873fa7f` 版本的机器翻译。请以英文版本为准。

<p align="center">
  <a href="https://www.kangentic.com"><img src="https://raw.githubusercontent.com/Kangentic/branding/main/resources/web/logo.png" alt="Kangentic 标志" width="96" /></a>
</p>

<h1 align="center">Kangentic</h1>

<p align="center">
  <strong>拖动卡片，代理随即启动。</strong><br />
  面向 AI 编码代理的代理式开发环境。
</p>

<p align="center">
  <a href="https://github.com/Kangentic/kangentic/releases/latest"><img src="https://img.shields.io/github/v/release/Kangentic/kangentic?style=flat-square" alt="最新版本" /></a>
  <a href="https://www.npmjs.com/package/kangentic"><img src="https://img.shields.io/npm/v/kangentic?style=flat-square" alt="npm 版本" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square" alt="AGPL-3.0 许可证" /></a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://kangentic.github.io/kangentic/readme/board-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="https://kangentic.github.io/kangentic/readme/board-light.png" />
      <img src="https://kangentic.github.io/kangentic/readme/board-dark.png" alt="Kangentic 看板，任务位于“待办”“规划”“执行”和“代码审查”列中。每张运行中的卡片显示其代理的最新消息，所选代理的终端在看板下方打开。点击打开在线演示。" width="900" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">在线演示</a> |
  <a href="https://www.kangentic.com/getting-started/">快速入门</a> |
  <a href="https://www.kangentic.com/overview/">文档</a>
</p>

<!-- language-switcher -->
<p align="center">
  <a href="../README.md">English</a> |
  中文(简体) |
  <a href="README.zh-TW.md">中文(繁體)</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.de.md">Deutsch</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.ja.md">日本語</a> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.ru.md">Русский</a> |
  <a href="README.pt-BR.md">Português (Brasil)</a> |
  <a href="README.tr.md">Türkçe</a> |
  <a href="README.pl.md">Polski</a> |
  <a href="README.cs.md">Čeština</a> |
  <a href="README.hu.md">Magyar</a>
</p>
<!-- /language-switcher -->

## 功能

编码代理可以独立完成一项任务，而 Git 工作树可以让多个代理同时运行。这时瓶颈就变成了你自己：哪个代理在等待你的回复，哪个已经完成，每个分支又去了哪里。Kangentic 把所有会话放在一个看板上，并标出需要你处理的那些。

### 在一个看板上运行所有代理

- **一个看板，所有代理。** 每张卡片显示其模型、上下文窗口的使用量以及代理最后说的话，需要你处理的卡片会带有标记。
- **Kangentic Mobile。** 只需配对一次手机，就能在离开工位时查看代理状态、回答代理卡住的问题并审查其差异。连接采用端到端加密，可通过 Kangentic 的中继或你自己托管的中继。可从 [App Store](https://apps.apple.com/app/kangentic/id6794952339) 或 [Google Play](https://play.google.com/store/apps/details?id=com.kangentic.mobile) 获取。
- **十六种代理 CLI。** 用 Claude Code 做规划、用 Codex 做构建，或者在所有地方都使用同一个 CLI。Kangentic 运行你已有的 CLI，并使用你已配置好的凭据。无需 API 密钥，无需代理服务器，无需 Kangentic 帐户。
- **在远程主机上运行代理。** 将项目放在一台通过 SSH 访问的 Linux 机器上，其仓库、代理、构建和测试都在那里运行。看板保留在你的电脑上，即使连接断开或退出应用，代理也会继续工作。有关设置和限制，请参阅 [SSH 远程主机](https://www.kangentic.com/features/ssh-remote-hosts/)。
- **所有项目集中一处。** 每个仓库都有自己的看板，Agent Monitor 会显示所有看板中正在运行的代理。
- **在看板上审查。** “更改”面板显示每个任务的差异和提交历史。GitHub 或 Azure DevOps 上关联的拉取请求会显示其状态以及是否可以合并。
- **免费且开源。** 采用 AGPL-3.0 许可证，包含所有功能，没有付费版本。

### 定制工作流

- **列。** 重命名、添加和重新连接列，直到看板符合你的交付方式。每一列都有自己的代理、模型、推理强度和权限模式。这些设置会随仓库一起提交到 `kangentic.json` 中，因此团队成员会得到相同的看板，而任务和代理会话则保留在每个人自己的机器上。
- **自动化。** 当任务进入某一列、其代理完成一轮对话或任务离开该列时，该列可以向代理发送消息或斜杠命令、运行脚本、调用 Webhook、通知你，或将任务移到下一列。可以用自然语言写一个条件，由代理检查，以决定某个步骤是否运行。
- **工作流。** 向工作流代理提供一份简要说明，审查它规划出的关联任务，然后按“开始”。每个任务会在其依赖的任务到达“完成”时启动，一个工作流可以跨越多个项目。
- **操作看板的代理。** 借助 Kangentic 的 MCP 服务器，正在运行的代理可以创建任务、移动自己的卡片、搜索过去的对话，以及给另一个任务的代理发消息，因此写在提示中的规则就能推动工作向前进行。

## 它适合你吗？

**如果你符合以下情况，它很适合你：**

- 同时运行多个编码代理，并且搞不清哪个在等你。
- 在多个项目或客户之间处理任务，希望在一个视图中看到所有代理。
- 希望在已付费的套餐上混用 Claude Code、Codex 和其他 CLI。
- 有多步骤的工作流，并希望按项目定制其代理和自动化。
- 希望离开电脑时也能在手机上回复代理。

**如果你符合以下情况，它可能不适合你：**

- 更喜欢一次只做一项任务，从头做到尾。
- 只在单个项目中工作，很少切换。
- 不使用代理 CLI，或者更喜欢 Cursor 或 Claude Desktop 之类的应用。
- 在开发方式上用不到工作流或自动化。
- 想要一个托管服务来运行代理，无需安装任何应用。

如果你觉得它有用，点个 ⭐ 可以帮助其他开发者发现 Kangentic。

## 安装

```bash
npx kangentic
```

此命令会从 [GitHub Releases](https://github.com/Kangentic/kangentic/releases/latest) 下载适用于你平台的最新版本，安装并打开它。之后应用会自动更新。如果你更想自己运行安装程序，也可以在发布页面找到它们。

**要求**

- Windows x64、Apple Silicon 或 Intel 上的 macOS 13 或更高版本，或 Linux x64 或 arm64（`.deb` 或 `.rpm`）。
- `npx` 需要 Node.js 20 或更高版本，另需 Git 2.26 或更高版本。
- 至少一个已安装并登录的[受支持的代理 CLI](#supported-agents)。

WSL 用户应安装 Windows 版本，并可选择一个 WSL 发行版作为终端 shell。如果将代理 CLI 的路径设置为发行版中的副本，安装在该发行版中的代理 CLI 就会在那里运行。项目本身请保留在 Windows 驱动器上。[安装指南](https://www.kangentic.com/guide/installation/)介绍了各个平台的安装方法。

## 工作原理

1. **配置看板。** 保留默认列或重新调整，并为每一列选择要运行的代理和权限模式。
2. **创建任务。** 为任务填写标题和提示，或者从 GitHub Issues、GitHub Projects、Azure DevOps、Asana、Jira、Linear、Trello、GitLab 或 Obsidian 库导入任务。
3. **拖动即运行。** Kangentic 会创建工作树，应用该列的权限模式，并启动代理。
4. **观看编码过程。** 在实时终端中跟踪代理，在它提问时回答，完成后将卡片拖到下一列。

<a name="supported-agents"></a>
## 受支持的代理

[Claude Code](https://docs.anthropic.com/en/docs/claude-code)、[Codex CLI](https://developers.openai.com/codex/cli)、[Gemini CLI](https://github.com/google-gemini/gemini-cli)、[Cursor CLI](https://cursor.com/docs/cli/overview)、[GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started)、[Grok Build](https://github.com/xai-org/grok-build)、[Antigravity CLI](https://antigravity.google/docs/cli/getting-started)、[Goose CLI](https://github.com/aaif-goose/goose)、[OpenCode](https://opencode.ai/docs)、[Kilo CLI](https://kilo.ai/docs/cli)、[Aider](https://aider.chat/)、[Qwen Code](https://github.com/QwenLM/qwen-code)、[Kimi Code](https://github.com/MoonshotAI/kimi-code)、[Factory Droid](https://docs.factory.ai/cli/getting-started/overview)、[Warp (Oz CLI)](https://docs.warp.dev/reference/cli/cli)，以及以单轮对话方式运行本地模型的 [Ollama](https://ollama.com)。

重启后恢复会话、MCP 看板工具以及将历史记录交给下一个代理，这些功能取决于所用的 CLI。请参阅[各代理支持的功能](https://www.kangentic.com/features/agent-orchestration/#supported-agents)。

## 语言

Kangentic 的界面提供本页顶部列出的每种语言。可在 Settings > Language 中更改，Kangentic 会以所选语言重新启动。这些翻译由机器生成，欢迎审阅，[翻译](../docs/contributing/translations.md)一文说明了如何更正翻译。

## 数据与隐私

你的看板、任务和对话记录都保存在本地 SQLite 数据库中。代理 CLI 使用你自己的帐户连接各自的提供商，与在你的终端中运行时一样。

发布版本默认发送匿名使用事件（Umami）和错误报告（Sentry）。使用事件从不包含任务文本、提示或代码。设置 `KANGENTIC_TELEMETRY=0` 可同时关闭两者，设置 `KANGENTIC_ERROR_REPORTING=0` 则只关闭错误报告。应用内没有开关。应用还会检查 GitHub 上的更新和公告。完整列表请参阅[隐私政策](https://www.kangentic.com/privacy/)。

## 文档

先阅读[快速入门](https://www.kangentic.com/getting-started/)，再查阅有关列、自动化、工作流、MCP 服务器和配置的[文档](https://www.kangentic.com/overview/)。

## 开发

从源代码构建需要 Node.js 22.14 或更高版本，或者 24 或更高版本。

```bash
git clone https://github.com/Kangentic/kangentic.git
cd kangentic
npm install
npm start
```

## 贡献

有关项目结构、测试和约定，请参阅 [CONTRIBUTING.md](../CONTRIBUTING.md)。贡献者在其第一个拉取请求被合并之前需要签署 [CLA](../CLA.md)。

## 支持

- [GitHub Discussions](https://github.com/Kangentic/kangentic/discussions)：提问和功能请求
- [GitHub Issues](https://github.com/Kangentic/kangentic/issues)：报告 bug
- [support@kangentic.com](mailto:support@kangentic.com)：如果你不想公开发帖

要报告安全问题，请参阅 [SECURITY.md](../SECURITY.md)。

## 许可证

[AGPL-3.0](../LICENSE)。如需商业许可证，请发送电子邮件至 licensing@kangentic.com。
