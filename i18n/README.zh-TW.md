<!-- readme-translation source-blob=873fa7fd14c4ff954f602df4b28b0f7add338476 -->
> 這是 [README.md](../README.md) 在 `873fa7f` 的機器翻譯版本。內容以英文版本為準。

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
      <img src="https://kangentic.github.io/kangentic/readme/board-dark.png" alt="Kangentic 看板，工作分布在 To Do、Planning、Executing 和 Code Review 欄位中。每張執行中的卡片都會顯示其代理程式的最新訊息，所選代理程式的終端機則開啟在看板下方。點選可開啟線上示範。" width="900" />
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

## 功能

程式碼代理程式可以獨力完成一項工作，而 git 工作樹讓多個代理程式能同時執行。這時瓶頸就變成了你：哪個代理程式在等候提示、哪個已經完成，以及每個分支進行到哪裡。Kangentic 將每個工作階段放在同一個看板上，並標示出需要你處理的那些。

### 從同一個看板執行你的代理程式

- **一個看板，所有代理程式。** 每張卡片都會顯示其模型、內容視窗的使用量，以及代理程式最後說了什麼，需要你處理的卡片會加上標記。
- **Kangentic Mobile。** 只要配對手機一次，就能在離開座位時查看代理程式、回答代理程式停下來等候的問題，並檢閱其差異。連線採用端對端加密，透過 Kangentic 的轉送伺服器或你自行架設的轉送伺服器傳輸。可從 [App Store](https://apps.apple.com/app/kangentic/id6794952339) 或 [Google Play](https://play.google.com/store/apps/details?id=com.kangentic.mobile) 取得。
- **十六種代理程式 CLI。** 用 Claude Code 規劃、用 Codex 建置，或在各處都使用同一個 CLI。Kangentic 會以你已設定的認證執行你已安裝的 CLI。不需要 API 金鑰、不需要 Proxy，也不需要 Kangentic 帳戶。
- **遠端主機上的代理程式。** 將專案放在可透過 SSH 連線的 Linux 機器上，其存放庫、代理程式、建置和測試都會在那裡執行。看板留在你的電腦上，即使連線中斷或你結束應用程式，代理程式仍會繼續工作。如需設定方式與限制，請參閱 [SSH 遠端主機](https://www.kangentic.com/features/ssh-remote-hosts/)。
- **所有專案集中一處。** 每個存放庫都有自己的看板，而代理程式監視器會顯示在所有存放庫中執行的代理程式。
- **在看板上檢閱。** 變更面板會顯示每項工作的差異和提交歷程記錄。GitHub 或 Azure DevOps 上連結的提取要求會顯示其狀態，以及是否已可合併。
- **免費且開放原始碼。** 採用 AGPL-3.0，包含所有功能，沒有付費方案。

### 打造工作流程

- **欄位。** 重新命名、新增及重新串接欄位，直到看板符合你的交付方式。每個欄位都有自己的代理程式、模型、投入程度和權限模式。這些設定會隨存放庫一起提交到 `kangentic.json`，讓團隊成員取得相同的看板，而工作和代理程式工作階段則保留在每個人自己的電腦上。
- **自動化。** 當工作進入欄位、其代理程式完成一個回合，或工作離開欄位時，欄位可以傳送訊息或斜線命令給代理程式、執行指令碼、呼叫 Webhook、通知你，或將工作移到下一個欄位。以白話寫成的條件會由代理程式檢查，決定是否執行某個步驟。
- **工作流程。** 給工作流程代理程式一份簡介，檢閱它規劃的相互連結工作，然後按下「開始」。每項工作會在其等候的工作到達「完成」時開始，而一個工作流程可以橫跨多個專案。
- **能操作看板的代理程式。** Kangentic 的 MCP 伺服器讓執行中的代理程式可以建立工作、移動自己的卡片、搜尋過去的對話，以及傳訊息給另一項工作的代理程式，因此寫在提示中的規則就能推動工作進展。

## 適合你嗎？

**如果你符合以下情況，就很適合：**

- 同時執行多個程式碼代理程式，卻搞不清楚哪一個在等你。
- 在多個專案或客戶之間處理工作，希望在同一個畫面中看到所有代理程式。
- 想在已付費的方案上混用 Claude Code、Codex 和其他 CLI。
- 有多步驟的工作流程，並想針對每個專案自訂其代理程式與自動化。
- 想在離開座位時用手機回覆代理程式。

**如果你符合以下情況，可能就不適合：**

- 偏好一次只處理一項工作，從頭做到尾。
- 只在單一專案中工作，很少切換。
- 不使用代理程式 CLI，或偏好 Cursor 或 Claude Desktop 之類的應用程式。
- 開發方式中用不到工作流程或自動化。
- 想要由託管服務執行代理程式，不需安裝任何應用程式。

如果這看起來有用，給個 ⭐ 能幫助其他開發人員找到 Kangentic。

## 安裝

```bash
npx kangentic
```

這會從 [GitHub Releases](https://github.com/Kangentic/kangentic/releases/latest) 下載適用於你平台的最新版本，並加以安裝及開啟。之後應用程式會自行更新。如果你想自行執行安裝程式，也可以在發行頁面上找到。

**需求**

- Windows x64、Apple Silicon 或 Intel 上的 macOS 13 或更新版本，或是 Linux x64 或 arm64（`.deb` 或 `.rpm`）。
- `npx` 需要 Node.js 20 或更新版本，另需 Git 2.26 或更新版本。
- 至少一個已安裝並登入的[支援的代理程式 CLI](#supported-agents)。

WSL 使用者請安裝 Windows 版本，並可選擇 WSL 發行版作為終端機殼層。安裝在發行版內的代理程式 CLI，只要將其路徑設為發行版中的那一份，就會在發行版內執行。專案本身請保留在 Windows 磁碟機上。[安裝指南](https://www.kangentic.com/guide/installation/)涵蓋各個平台。

## 運作方式

1. **設定看板。** 保留預設欄位或重新調整，並為每個欄位選擇要執行的代理程式和權限模式。
2. **建立工作。** 為工作提供標題和提示，或從 GitHub Issues、GitHub Projects、Azure DevOps、Asana、Jira、Linear、Trello、GitLab 或 Obsidian 保存庫匯入。
3. **拖曳即執行。** Kangentic 會建立工作樹、套用欄位的權限模式，並啟動代理程式。
4. **看著它寫程式。** 在即時終端機中追蹤代理程式，在它提問時回答，並在完成時將卡片拖往下一欄。

<a name="supported-agents"></a>
## 支援的代理程式

[Claude Code](https://docs.anthropic.com/en/docs/claude-code)、[Codex CLI](https://developers.openai.com/codex/cli)、[Gemini CLI](https://github.com/google-gemini/gemini-cli)、[Cursor CLI](https://cursor.com/docs/cli/overview)、[GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started)、[Grok Build](https://github.com/xai-org/grok-build)、[Antigravity CLI](https://antigravity.google/docs/cli/getting-started)、[Goose CLI](https://github.com/aaif-goose/goose)、[OpenCode](https://opencode.ai/docs)、[Kilo CLI](https://kilo.ai/docs/cli)、[Aider](https://aider.chat/)、[Qwen Code](https://github.com/QwenLM/qwen-code)、[Kimi Code](https://github.com/MoonshotAI/kimi-code)、[Factory Droid](https://docs.factory.ai/cli/getting-started/overview)、[Warp (Oz CLI)](https://docs.warp.dev/reference/cli/cli)，以及以單回合聊天方式使用本機模型的 [Ollama](https://ollama.com)。

重新啟動後繼續工作、MCP 看板工具，以及將歷程記錄交給下一個代理程式，這些功能是否可用取決於 CLI。請參閱[各代理程式支援的功能](https://www.kangentic.com/features/agent-orchestration/#supported-agents)。

## 語言

Kangentic 的介面提供本頁頂端列出的每種語言。可在 Settings > Language 下變更，Kangentic 會以該語言重新啟動。翻譯由機器產生並開放審閱，[翻譯](../docs/contributing/translations.md)說明如何更正翻譯。

## 資料與隱私權

你的看板、工作和對話記錄都保存在本機 SQLite 資料庫中。代理程式 CLI 會以你自己的帳戶連線到各自的提供者，就像在你的終端機中一樣。

發行組建預設會傳送匿名使用事件 (Umami) 和錯誤報告 (Sentry)。使用事件絕不包含工作文字、提示或程式碼。設定 `KANGENTIC_TELEMETRY=0` 可同時關閉兩者，或設定 `KANGENTIC_ERROR_REPORTING=0` 只關閉錯誤報告。應用程式內沒有切換開關。應用程式也會向 GitHub 檢查更新和公告。完整清單請參閱[隱私權原則](https://www.kangentic.com/privacy/)。

## 文件

從[快速入門](https://www.kangentic.com/getting-started/)開始，再參閱[文件](https://www.kangentic.com/overview/)了解欄位、自動化、工作流程、MCP 伺服器和組態。

## 開發

從原始碼建置需要 Node.js 22.14 或更新版本，或 24 或更新版本。

```bash
git clone https://github.com/Kangentic/kangentic.git
cd kangentic
npm install
npm start
```

## 參與貢獻

如需專案結構、測試和慣例，請參閱 [CONTRIBUTING.md](../CONTRIBUTING.md)。貢獻者須在第一個提取要求合併前簽署 [CLA](../CLA.md)。

## 支援

- [GitHub Discussions](https://github.com/Kangentic/kangentic/discussions) 用於提問和功能要求
- [GitHub Issues](https://github.com/Kangentic/kangentic/issues) 用於回報錯誤
- [support@kangentic.com](mailto:support@kangentic.com)：如果你不想公開張貼，可寄信至此

若要回報安全性問題，請參閱 [SECURITY.md](../SECURITY.md)。

## 授權

[AGPL-3.0](../LICENSE)。如需商業授權，請寄電子郵件至 licensing@kangentic.com。
