<!-- readme-translation source-blob=261a3f50a461ba8a89aa7bdc36b0d99f1783e7c3 -->
> Dies ist eine maschinelle Übersetzung von [README.md](../README.md) mit Stand `261a3f5`. Maßgeblich ist die englische Version.

<p align="center">
  <a href="https://www.kangentic.com"><img src="https://raw.githubusercontent.com/Kangentic/branding/main/resources/web/logo.png" alt="Kangentic-Logo" width="96" /></a>
</p>

<h1 align="center">Kangentic</h1>

<p align="center">
  <strong>Karte ziehen. Agent startet.</strong><br />
  Eine agentische Entwicklungsumgebung für KI-Coding-Agents.
</p>

<p align="center">
  <a href="https://github.com/Kangentic/kangentic/releases/latest"><img src="https://img.shields.io/github/v/release/Kangentic/kangentic?style=flat-square" alt="Neuestes Release" /></a>
  <a href="https://www.npmjs.com/package/kangentic"><img src="https://img.shields.io/npm/v/kangentic?style=flat-square" alt="npm-Version" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square" alt="AGPL-3.0-Lizenz" /></a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://kangentic.github.io/kangentic/readme/board-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="https://kangentic.github.io/kangentic/readme/board-light.png" />
      <img src="https://kangentic.github.io/kangentic/readme/board-dark.png" alt="Das Kangentic-Board mit Aufgaben in To Do, Planning, Executing und Code Review. Jede laufende Karte zeigt die neueste Nachricht ihres Agents, und das Terminal des ausgewählten Agents ist unter dem Board geöffnet. Öffnet die Live-Demo." width="900" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">Live-Demo</a> |
  <a href="https://www.kangentic.com/getting-started/">Schnellstart</a> |
  <a href="https://www.kangentic.com/overview/">Dokumentation</a>
</p>

<!-- language-switcher -->
<p align="center">
  <a href="../README.md">English</a> |
  <a href="README.zh-CN.md">中文(简体)</a> |
  <a href="README.zh-TW.md">中文(繁體)</a> |
  <a href="README.fr.md">Français</a> |
  Deutsch |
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

## Was Kangentic macht

Ein Coding-Agent kann eine Aufgabe selbstständig bearbeiten, und dank Git-Worktrees können mehrere gleichzeitig laufen. Der Engpass sind dann Sie: welcher Agent auf eine Eingabe wartet, welcher fertig ist und wo die einzelnen Branches geblieben sind. Kangentic zeigt alle Sitzungen auf einem Board und markiert diejenigen, die Sie brauchen.

### Alle Agents über ein Board steuern

- **Ein Board für alle Agents.** Jede Karte zeigt das Modell, die Auslastung des Kontextfensters und die letzte Nachricht des Agents. Karten, die Sie brauchen, sind markiert.
- **Kangentic Mobile.** Koppeln Sie Ihr Smartphone einmal. Danach können Sie auch fern vom Schreibtisch nach Ihren Agents sehen, die Frage beantworten, bei der ein Agent angehalten hat, und sein Diff prüfen. Die Verbindung ist Ende-zu-Ende-verschlüsselt und läuft über das Relay von Kangentic oder ein selbst gehostetes. Erhältlich im [App Store](https://apps.apple.com/app/kangentic/id6794952339) oder bei [Google Play](https://play.google.com/store/apps/details?id=com.kangentic.mobile).
- **Sechzehn Agent-CLIs.** Planen Sie mit Claude Code und entwickeln Sie mit Codex, oder verwenden Sie überall dieselbe CLI. Kangentic führt die CLIs aus, die Sie bereits haben, mit den Anmeldedaten, die Sie bereits konfiguriert haben. Kein API-Schlüssel, kein Proxy, kein Kangentic-Konto.
- **Agents auf einem Remote-Host.** Legen Sie ein Projekt auf einem Linux-Rechner ab, den Sie über SSH erreichen, und Repository, Agents, Builds und Tests laufen dort. Das Board bleibt auf Ihrem Computer, und die Agents arbeiten weiter, auch wenn die Verbindung abbricht oder Sie die App beenden. Informationen zu Einrichtung und Einschränkungen finden Sie unter [SSH-Remote-Hosts](https://www.kangentic.com/features/ssh-remote-hosts/).
- **Alle Projekte an einem Ort.** Jedes Repository erhält ein eigenes Board, und der Agent Monitor zeigt die laufenden Agents aus allen Repositorys.
- **Review auf dem Board.** Das Panel „Changes“ zeigt Diff und Commit-Verlauf jeder Aufgabe. Ein verknüpfter Pull Request auf GitHub oder Azure DevOps zeigt seinen Status und ob er bereit zum Mergen ist.
- **Kostenlos und Open Source.** AGPL-3.0, mit allen Funktionen und ohne kostenpflichtige Stufe.

### Den Workflow gestalten

- **Spalten.** Benennen Sie Spalten um, fügen Sie neue hinzu und verknüpfen Sie sie neu, bis das Board zu Ihrer Arbeitsweise passt. Jede Spalte hat ihren eigenen Agent, ihr eigenes Modell, ihre eigene Effort-Stufe und ihren eigenen Berechtigungsmodus. Die Konfiguration wird in `kangentic.json` mit dem Repository committet, sodass Teammitglieder dasselbe Board erhalten, während Aufgaben und Agent-Sitzungen auf dem Rechner der jeweiligen Person bleiben.
- **Automatisierungen.** Wenn eine Aufgabe in eine Spalte gelangt, ihr Agent einen Turn beendet oder die Aufgabe die Spalte verlässt, kann die Spalte dem Agent eine Nachricht oder einen Slash-Befehl senden, ein Skript ausführen, einen Webhook aufrufen, Sie benachrichtigen oder die Aufgabe in die nächste Spalte verschieben. Eine in einfachen Worten formulierte Bedingung, die ein Agent prüft, entscheidet, ob ein Schritt ausgeführt wird.
- **Workflows.** Geben Sie dem Workflow-Agent ein Briefing, prüfen Sie die verknüpften Aufgaben, die er plant, und klicken Sie auf „Start“. Jede Aufgabe startet, sobald die Aufgaben, auf die sie wartet, „Done“ erreichen. Ein Workflow kann mehrere Projekte umfassen.
- **Agents, die mit dem Board arbeiten.** Über den MCP-Server von Kangentic kann ein laufender Agent Aufgaben erstellen, seine eigene Karte verschieben, frühere Unterhaltungen durchsuchen und dem Agent einer anderen Aufgabe Nachrichten senden. So kann eine Regel in einem Prompt die Arbeit voranbringen.

## Ist Kangentic das Richtige für Sie?

**Kangentic passt gut zu Ihnen, wenn Sie:**

- mehrere Coding-Agents gleichzeitig ausführen und den Überblick verlieren, welcher auf Sie wartet.
- Aufgaben aus mehreren Projekten oder für mehrere Kunden jonglieren und alle Agents in einer Ansicht sehen möchten.
- Claude Code, Codex und andere CLIs mit Tarifen kombinieren möchten, für die Sie bereits bezahlen.
- einen mehrstufigen Workflow haben und dessen Agents und Automatisierungen pro Projekt anpassen möchten.
- Ihren Agents vom Smartphone aus antworten möchten, wenn Sie unterwegs sind.

**Kangentic ist wahrscheinlich nichts für Sie, wenn Sie:**

- lieber eine Aufgabe nach der anderen von Anfang bis Ende bearbeiten.
- in einem einzigen Projekt arbeiten und selten wechseln.
- keine Agent-CLIs verwenden oder Apps wie Cursor oder Claude Desktop bevorzugen.
- bei Ihrer Entwicklungsarbeit keine Verwendung für Workflows oder Automatisierungen haben.
- einen gehosteten Dienst zum Ausführen Ihrer Agents möchten, ohne eine App zu installieren.

Wenn Sie das nützlich finden, hilft ein ⭐ anderen Entwicklern, Kangentic zu finden.

## Installation

```bash
npx kangentic
```

Dieser Befehl lädt das neueste Release für Ihre Plattform von [GitHub Releases](https://github.com/Kangentic/kangentic/releases/latest) herunter, installiert und öffnet es. Danach aktualisiert sich die App selbst. Die Installationsprogramme finden Sie auch auf der Releases-Seite, falls Sie lieber selbst eines ausführen möchten.

Alternativ können Sie Ihren Paketmanager verwenden. Die App aktualisiert sich auch in beiden Fällen selbst.

```bash
brew install kangentic/tap/kangentic   # macOS
winget install Kangentic.Kangentic     # Windows
```

**Voraussetzungen**

- Windows x64, macOS 13 oder höher auf Apple Silicon oder Intel, oder Linux x64 oder arm64 (`.deb` oder `.rpm`).
- Node.js 20 oder höher für `npx` sowie Git 2.26 oder höher.
- Mindestens eine [unterstützte Agent-CLI](#supported-agents), installiert und angemeldet.

WSL-Benutzer installieren die Windows-Version und können eine WSL-Distribution als Terminal-Shell auswählen. Eine Agent-CLI, die in einer Distribution installiert ist, wird dort ausgeführt, wenn Sie ihren Pfad auf die Kopie in der Distribution festlegen. Belassen Sie das Projekt selbst auf einem Windows-Laufwerk. Die [Installationsanleitung](https://www.kangentic.com/guide/installation/) behandelt jede Plattform.

## So funktioniert es

1. **Board konfigurieren.** Behalten Sie die Standardspalten bei oder passen Sie sie an, und wählen Sie für jede Spalte den Agent und den Berechtigungsmodus aus.
2. **Aufgabe erstellen.** Geben Sie ihr einen Titel und einen Prompt, oder importieren Sie eine Aufgabe aus GitHub Issues, GitHub Projects, Azure DevOps, Asana, Jira, Linear, Trello, GitLab oder einem Obsidian-Vault.
3. **Zum Starten ziehen.** Kangentic erstellt den Worktree, wendet den Berechtigungsmodus der Spalte an und startet den Agent.
4. **Beim Programmieren zusehen.** Verfolgen Sie den Agent in seinem Live-Terminal, antworten Sie, wenn er fragt, und ziehen Sie die Karte weiter, wenn er fertig ist.

<a name="supported-agents"></a>
## Unterstützte Agents

[Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex CLI](https://developers.openai.com/codex/cli), [Gemini CLI](https://github.com/google-gemini/gemini-cli), [Cursor CLI](https://cursor.com/docs/cli/overview), [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started), [Grok Build](https://github.com/xai-org/grok-build), [Antigravity CLI](https://antigravity.google/docs/cli/getting-started), [Goose CLI](https://github.com/aaif-goose/goose), [OpenCode](https://opencode.ai/docs), [Kilo CLI](https://kilo.ai/docs/cli), [Aider](https://aider.chat/), [Qwen Code](https://github.com/QwenLM/qwen-code), [Kimi Code](https://github.com/MoonshotAI/kimi-code), [Factory Droid](https://docs.factory.ai/cli/getting-started/overview), [Warp (Oz CLI)](https://docs.warp.dev/reference/cli/cli) und [Ollama](https://ollama.com) für lokale Modelle als Chat mit nur einem Turn.

Das Fortsetzen nach einem Neustart, die MCP-Board-Tools und die Übergabe des Verlaufs an den nächsten Agent hängen von der CLI ab. Siehe [Was die einzelnen Agents unterstützen](https://www.kangentic.com/features/agent-orchestration/#supported-agents).

## Sprachen

Die Oberfläche von Kangentic ist in allen Sprachen verfügbar, die oben auf dieser Seite aufgeführt sind. Ändern Sie die Sprache unter Settings > Language, und Kangentic startet in dieser Sprache neu. Die Übersetzungen sind maschinell erstellt und können von allen geprüft werden. Unter [Übersetzungen](../docs/contributing/translations.md) wird erklärt, wie Sie eine Übersetzung korrigieren.

## Daten und Datenschutz

Ihre Boards, Aufgaben und Transkripte bleiben in einer lokalen SQLite-Datenbank. Die Agent-CLIs kommunizieren über Ihre eigenen Konten mit ihren jeweiligen Anbietern, genau wie in Ihrem Terminal.

Release-Builds senden standardmäßig anonyme Nutzungsereignisse (Umami) und Fehlerberichte (Sentry). Nutzungsereignisse enthalten niemals Aufgabentexte, Prompts oder Code. Legen Sie `KANGENTIC_TELEMETRY=0` fest, um beides zu deaktivieren, oder `KANGENTIC_ERROR_REPORTING=0`, um nur Fehlerberichte zu deaktivieren. In der App gibt es dafür keinen Schalter. Die App prüft außerdem GitHub auf Updates und Ankündigungen. Die vollständige Liste finden Sie in der [Datenschutzerklärung](https://www.kangentic.com/privacy/).

## Dokumentation

Beginnen Sie mit dem [Schnellstart](https://www.kangentic.com/getting-started/) und lesen Sie dann die [Dokumentation](https://www.kangentic.com/overview/) zu Spalten, Automatisierungen, Workflows, dem MCP-Server und der Konfiguration.

## Entwicklung

Zum Erstellen aus dem Quellcode ist Node.js 22.14 oder höher bzw. 24 oder höher erforderlich.

```bash
git clone https://github.com/Kangentic/kangentic.git
cd kangentic
npm install
npm start
```

## Mitwirken

Informationen zu Projektstruktur, Tests und Konventionen finden Sie in [CONTRIBUTING.md](../CONTRIBUTING.md). Mitwirkende unterzeichnen eine [CLA](../CLA.md), bevor ihr erster Pull Request gemergt wird.

## Support

- [GitHub Discussions](https://github.com/Kangentic/kangentic/discussions) für Fragen und Feature-Anfragen
- [GitHub Issues](https://github.com/Kangentic/kangentic/issues) für Fehlerberichte
- [support@kangentic.com](mailto:support@kangentic.com), wenn Sie lieber nicht öffentlich posten möchten

Informationen zum Melden eines Sicherheitsproblems finden Sie in [SECURITY.md](../SECURITY.md).

## Lizenz

[AGPL-3.0](../LICENSE). Für eine kommerzielle Lizenz senden Sie eine E-Mail an licensing@kangentic.com.
