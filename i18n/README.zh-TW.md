<!-- readme-translation source-blob=261a3f50a461ba8a89aa7bdc36b0d99f1783e7c3 -->
> 這是 [README.md](../README.md) 於 `261a3f5` 的機器翻譯。請以英文版為準。

<p align="center">
  <a href="https://www.kangentic.com"><img src="https://raw.githubusercontent.com/Kangentic/branding/main/resources/web/logo.png" alt="Kangentic 標誌" width="96" /></a>
</p>

<h1 align="center">Kangentic</h1>

<p align="center">
  <strong>拖曳卡片，代理程式隨即啟動。</strong><br />
  為 AI 程式碼代理程式打造的代理式開發環境。
</p>

<p align="center">
  <a href="https://github.com/Kangentic/kangentic/releases/latest"><img src="https://img.shields.io/github/v/release/Kangentic/kangentic?style=flat-square" alt="最新版本" /></a>
  <a href="https://www.npmjs.com/package/kangentic"><img src="https://img.shields.io/npm/v/kangentic?style=flat-square" alt="npm 版本" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square" alt="AGPL-3.0 授權" /></a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://kangentic.github.io/kangentic/readme/board-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="https://kangentic.github.io/kangentic/readme/board-light.png" />
      <img src="https://kangentic.github.io/kangentic/readme/board-dark.png" alt="Kangentic 看板，工作分布在 To Do、Planning、Executing 和 Code Review 欄。每張執行中的卡片都會顯示其代理程式的最新訊息，所選代理程式的終端機則在看板下方開啟。點選可開啟線上示範。" width="900" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">線上示範</a> |
  <a href="https://www.kangentic.com/getting-started/">快速入門</a> |
  <a href="https://www.kangentic.com/overview/">文件</a>
</p>

<!-- language-switcher -->
<p align="center">
  <a href="../README.md">English</a> |
  <a href="README.zh-CN.md">中文(简体)</a> |
  中文(繁體) |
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

## 功能介紹

程式碼代理程式可以自行完成一項工作，而 Git 工作樹可讓多個代理程式同時執行。這時瓶頸就變成您自己：哪個代理程式在等候提示、哪個已經完成，以及每個分支到哪裡去了。Kangentic 將所有工作階段放在同一個看板上，並標示出需要您處理的工作階段。

### 在一個看板上執行您的代理程式

- **一個看板，所有代理程式。** 每張卡片都會顯示其模型、內容視窗的使用量，以及代理程式最後說的話，並標示出需要您處理的卡片。
- **Kangentic Mobile。** 只需配對手機一次，之後離開座位時也能查看代理程式、回答讓代理程式停下來的問題，以及檢閱其差異。連線採用端對端加密，透過 Kangentic 的轉送服務或您自行架設的轉送服務進行。請從 [App Store](https://apps.apple.com/app/kangentic/id6794952339) 或 [Google Play](https://play.google.com/store/apps/details?id=com.kangentic.mobile) 取得。
- **十六種代理程式 CLI。** 使用 Claude Code 規劃並使用 Codex 建置，或全程使用同一個 CLI。Kangentic 會以您已設定的認證執行您已有的 CLI。不需要 API 金鑰、不需要 Proxy，也不需要 Kangentic 帳戶。
- **遠端主機上的代理程式。** 將專案放在您透過 SSH 連線的 Linux 電腦上，其存放庫、代理程式、建置和測試都會在該處執行。看板會留在您的電腦上，即使連線中斷或您結束應用程式，代理程式仍會繼續工作。如需設定方式和限制，請參閱 [SSH 遠端主機](https://www.kangentic.com/features/ssh-remote-hosts/)。
- **所有專案集中在一處。** 每個存放庫都有自己的看板，而代理程式監視器會顯示所有看板中正在執行的代理程式。
- **在看板上檢閱。** 變更面板會顯示每項工作的差異和提交歷程記錄。連結的 GitHub 或 Azure DevOps 提取要求會顯示其狀態，以及是否已可合併。
- **免費且開放原始碼。** 採用 AGPL-3.0，包含所有功能，沒有付費方案。

### 打造您的工作流程

- **欄。** 重新命名、新增和重新串接欄，直到看板符合您的交付方式。每一欄都有自己的代理程式、模型、投入程度和權限模式。設定會以 `kangentic.json` 隨存放庫一起提交，讓團隊成員取得相同的看板，而工作和代理程式工作階段則留在每個人的電腦上。
- **自動化。** 當工作進入某一欄、其代理程式完成一個回合，或工作離開時，該欄可以傳送訊息或斜線命令給代理程式、執行指令碼、呼叫 Webhook、通知您，或將工作移至下一欄。以一般文字撰寫的條件會由代理程式檢查，決定是否執行某個步驟。
- **工作流程。** 為工作流程代理程式提供簡要說明，檢閱它規劃的連結工作，然後按下 [開始]。每項工作會在其等候的工作到達 Done 時啟動，而且一個工作流程可以橫跨多個專案。
- **會操作看板的代理程式。** Kangentic 的 MCP 伺服器可讓執行中的代理程式建立工作、移動自己的卡片、搜尋過去的對話，以及傳送訊息給其他工作的代理程式，因此寫在提示中的規則就能推動工作前進。

## 適合您嗎？

**如果您符合下列情況，它很適合您：**

- 同時執行多個程式碼代理程式，而且搞不清楚哪個正在等您。
- 同時處理多個專案或客戶的工作，並希望在同一個檢視中看到所有代理程式。
- 想要在您已付費的方案上混用 Claude Code、Codex 和其他 CLI。
- 有多步驟的工作流程，並想要依專案自訂其代理程式和自動化。
- 想要在離開座位時從手機回覆您的代理程式。

**如果您符合下列情況，它可能不適合您：**

- 偏好一次處理一項工作，從頭做到尾。
- 只在單一專案中工作，而且很少切換。
- 不使用代理程式 CLI，或偏好 Cursor 或 Claude Desktop 之類的應用程式。
- 在您的開發方式中用不到工作流程或自動化。
- 想要以託管服務執行您的代理程式，而不必安裝應用程式。

如果您覺得這個專案實用，給個 ⭐ 可以幫助其他開發人員找到 Kangentic。

## 安裝

```bash
npx kangentic
```

這會從 [GitHub Releases](https://github.com/Kangentic/kangentic/releases/latest) 下載適用於您平台的最新版本，加以安裝並開啟。之後應用程式會自行更新。如果您想要自行執行安裝程式，也可以在版本頁面上找到。

或者使用您的套件管理員。無論使用哪一種，應用程式之後仍會自行更新。

```bash
brew install kangentic/tap/kangentic   # macOS
winget install Kangentic.Kangentic     # Windows
```

**需求**

- Windows x64、Apple Silicon 或 Intel 上的 macOS 13 或更新版本，或是 Linux x64 或 arm64 (`.deb` 或 `.rpm`)。
- Node.js 20 或更新版本 (供 `npx` 使用)，以及 Git 2.26 或更新版本。
- 至少一個[支援的代理程式 CLI](#supported-agents)，且已安裝並登入。

WSL 使用者請安裝 Windows 版本，並可選擇 WSL 發行版本作為終端機殼層。將代理程式 CLI 的路徑設為發行版本中的複本時，安裝在該發行版本內的 CLI 就會在其中執行。請將專案本身保留在 Windows 磁碟機上。[安裝指南](https://www.kangentic.com/guide/installation/)涵蓋每個平台。

## 運作方式

1. **設定您的看板。** 保留預設欄或重新調整，並選擇每一欄執行的代理程式和權限模式。
2. **建立工作。** 輸入標題和提示，或從 GitHub Issues、GitHub Projects、Azure DevOps、Asana、Jira、Linear、Trello、GitLab 或 Obsidian 保存庫匯入工作。
3. **拖曳以執行。** Kangentic 會建立工作樹、套用該欄的權限模式，並啟動代理程式。
4. **看它撰寫程式碼。** 在即時終端機中追蹤代理程式，在它提問時回答，並在完成後將卡片拖曳到下一欄。

<a name="supported-agents"></a>
## 支援的代理程式

[Claude Code](https://docs.anthropic.com/en/docs/claude-code)、[Codex CLI](https://developers.openai.com/codex/cli)、[Gemini CLI](https://github.com/google-gemini/gemini-cli)、[Cursor CLI](https://cursor.com/docs/cli/overview)、[GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started)、[Grok Build](https://github.com/xai-org/grok-build)、[Antigravity CLI](https://antigravity.google/docs/cli/getting-started)、[Goose CLI](https://github.com/aaif-goose/goose)、[OpenCode](https://opencode.ai/docs)、[Kilo CLI](https://kilo.ai/docs/cli)、[Aider](https://aider.chat/)、[Qwen Code](https://github.com/QwenLM/qwen-code)、[Kimi Code](https://github.com/MoonshotAI/kimi-code)、[Factory Droid](https://docs.factory.ai/cli/getting-started/overview)、[Warp (Oz CLI)](https://docs.warp.dev/reference/cli/cli)，以及以單回合聊天方式使用本機模型的 [Ollama](https://ollama.com)。

重新啟動後繼續執行、MCP 看板工具，以及將歷程記錄交接給下一個代理程式，都取決於 CLI。請參閱[每個代理程式支援的功能](https://www.kangentic.com/features/agent-orchestration/#supported-agents)。

## 語言

Kangentic 的介面提供本頁頂端列出的每種語言。您可以在 Settings > Language 下變更語言，Kangentic 會以該語言重新啟動。翻譯由機器產生並開放檢閱，[翻譯](../docs/contributing/translations.md)說明如何更正翻譯。

## 資料與隱私權

您的看板、工作和文字記錄都會留在本機 SQLite 資料庫中。代理程式 CLI 會以您自己的帳戶連線到各自的提供者，就像在您的終端機中一樣。

發行組建預設會傳送匿名使用事件 (Umami) 和錯誤報告 (Sentry)。使用事件絕不會包含工作文字、提示或程式碼。設定 `KANGENTIC_TELEMETRY=0` 可同時關閉兩者，或設定 `KANGENTIC_ERROR_REPORTING=0` 僅關閉錯誤報告。應用程式內沒有切換開關。應用程式也會向 GitHub 檢查更新和公告。如需完整清單，請參閱[隱私權原則](https://www.kangentic.com/privacy/)。

## 文件

請從[快速入門](https://www.kangentic.com/getting-started/)開始，接著參閱[文件](https://www.kangentic.com/overview/)，了解欄、自動化、工作流程、MCP 伺服器和設定。

## 開發

從原始碼建置需要 Node.js 22.14 或更新版本，或是 24 或更新版本。

```bash
git clone https://github.com/Kangentic/kangentic.git
cd kangentic
npm install
npm start
```

## 參與貢獻

如需專案結構、測試和慣例，請參閱 [CONTRIBUTING.md](../CONTRIBUTING.md)。參與者須先簽署 [CLA](../CLA.md)，其第一個提取要求才會合併。

## 支援

- [GitHub Discussions](https://github.com/Kangentic/kangentic/discussions)：提出問題和功能要求
- [GitHub Issues](https://github.com/Kangentic/kangentic/issues)：回報錯誤
- [support@kangentic.com](mailto:support@kangentic.com)：如果您不想公開發文

若要回報安全性問題，請參閱 [SECURITY.md](../SECURITY.md)。

## 授權

[AGPL-3.0](../LICENSE)。如需商業授權，請寄送電子郵件至 licensing@kangentic.com。
