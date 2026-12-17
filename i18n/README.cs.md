<!-- readme-translation source-blob=261a3f50a461ba8a89aa7bdc36b0d99f1783e7c3 -->
> Toto je strojový překlad souboru [README.md](../README.md) v revizi `261a3f5`. Rozhodující je anglická verze.

<p align="center">
  <a href="https://www.kangentic.com"><img src="https://raw.githubusercontent.com/Kangentic/branding/main/resources/web/logo.png" alt="Logo Kangentic" width="96" /></a>
</p>

<h1 align="center">Kangentic</h1>

<p align="center">
  <strong>Přetáhnete kartu. Agent se spustí.</strong><br />
  Agentní vývojové prostředí pro AI agenty, kteří píšou kód.
</p>

<p align="center">
  <a href="https://github.com/Kangentic/kangentic/releases/latest"><img src="https://img.shields.io/github/v/release/Kangentic/kangentic?style=flat-square" alt="Nejnovější vydání" /></a>
  <a href="https://www.npmjs.com/package/kangentic"><img src="https://img.shields.io/npm/v/kangentic?style=flat-square" alt="Verze npm" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square" alt="Licence AGPL-3.0" /></a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://kangentic.github.io/kangentic/readme/board-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="https://kangentic.github.io/kangentic/readme/board-light.png" />
      <img src="https://kangentic.github.io/kangentic/readme/board-dark.png" alt="Nástěnka Kangentic s úkoly ve sloupcích To Do, Planning, Executing a Code Review. Každá spuštěná karta zobrazuje poslední zprávu svého agenta a pod nástěnkou je otevřený terminál vybraného agenta. Otevře živou ukázku." width="900" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">Živá ukázka</a> |
  <a href="https://www.kangentic.com/getting-started/">Rychlý start</a> |
  <a href="https://www.kangentic.com/overview/">Dokumentace</a>
</p>

<!-- language-switcher -->
<p align="center">
  <a href="../README.md">English</a> |
  <a href="README.zh-CN.md">中文(简体)</a> |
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
  Čeština |
  <a href="README.hu.md">Magyar</a>
</p>
<!-- /language-switcher -->

## Co aplikace dělá

Programovací agent zvládne úkol sám a díky pracovním stromům Gitu jich může běžet několik najednou. Omezením se pak stáváte vy: který agent čeká na pokyn, který už skončil a kam se poděly jednotlivé větve. Kangentic soustředí všechny relace na jednu nástěnku a označí ty, které vás potřebují.

### Řiďte agenty z jedné nástěnky

- **Jedna nástěnka, všichni agenti.** Každá karta zobrazuje svůj model, využití kontextového okna a poslední sdělení agenta. Karty, které vás potřebují, jsou označené.
- **Kangentic Mobile.** Telefon spárujete jednou a pak můžete i mimo svůj stůl kontrolovat agenty, odpovědět na otázku, na které se některý zastavil, a zkontrolovat jeho diff. Připojení je koncově šifrované a vede přes přenosový server Kangentic nebo přes váš vlastní. Aplikaci najdete v [App Store](https://apps.apple.com/app/kangentic/id6794952339) nebo na [Google Play](https://play.google.com/store/apps/details?id=com.kangentic.mobile).
- **Šestnáct CLI agentů.** Plánujte s Claude Code a vyvíjejte s Codex, nebo používejte všude jedno CLI. Kangentic spouští CLI, která už máte, s přihlašovacími údaji, které jste už nastavili. Žádný klíč API, žádný proxy server, žádný účet Kangentic.
- **Agenti na vzdáleném hostiteli.** Umístěte projekt na počítač s Linuxem dostupný přes SSH a jeho úložiště, agenti, sestavení i testy poběží tam. Nástěnka zůstává ve vašem počítači a agenti pracují dál i při výpadku připojení nebo po ukončení aplikace. Nastavení a omezení popisuje stránka [Vzdálení hostitelé SSH](https://www.kangentic.com/features/ssh-remote-hosts/).
- **Všechny projekty na jednom místě.** Každé úložiště má vlastní nástěnku a Agent Monitor zobrazuje agenty spuštěné ve všech z nich.
- **Kontrola přímo na nástěnce.** Panel Changes zobrazuje diff a historii commitů každého úkolu. U propojeného pull requestu na GitHubu nebo v Azure DevOps je vidět jeho stav a to, zda je připravený ke sloučení.
- **Zdarma a open source.** AGPL-3.0, všechny funkce v ceně a žádná placená úroveň.

### Přizpůsobte si pracovní postup

- **Sloupce.** Přejmenovávejte, přidávejte a přepojujte sloupce, dokud nástěnka neodpovídá tomu, jak vydáváte software. Každý sloupec má vlastního agenta, model, úroveň úsilí a režim oprávnění. Nastavení se commituje s úložištěm v souboru `kangentic.json`, takže kolegové v týmu dostanou stejnou nástěnku, zatímco úkoly a relace agentů zůstávají na počítači každého z nich.
- **Automatizace.** Když úkol vstoupí do sloupce, když jeho agent dokončí tah nebo když úkol sloupec opustí, může sloupec poslat agentovi zprávu nebo příkaz s lomítkem, spustit skript, zavolat webhook, upozornit vás nebo přesunout úkol do dalšího sloupce. O spuštění kroku rozhoduje podmínka zapsaná běžnými slovy, kterou vyhodnocuje agent.
- **Pracovní postupy.** Zadejte agentovi pracovního postupu stručné zadání, zkontrolujte propojené úkoly, které naplánuje, a stiskněte Start. Každý úkol se spustí, jakmile úkoly, na které čeká, dosáhnou sloupce Done. Jeden pracovní postup může zahrnovat několik projektů.
- **Agenti, kteří pracují s nástěnkou.** Server MCP aplikace Kangentic umožňuje spuštěnému agentovi vytvářet úkoly, přesouvat vlastní kartu, prohledávat minulé konverzace a posílat zprávy agentovi jiného úkolu, takže práci může posouvat i pravidlo zapsané v promptu.

## Je pro vás Kangentic vhodný?

**Hodí se pro vás, pokud:**

- spouštíte několik programovacích agentů najednou a ztrácíte přehled o tom, který na vás čeká.
- přecházíte mezi úkoly v několika projektech nebo pro více klientů a chcete mít všechny agenty v jednom zobrazení.
- chcete kombinovat Claude Code, Codex a další CLI v rámci tarifů, které už platíte.
- máte vícekrokový pracovní postup a chcete jeho agenty a automatizace přizpůsobit jednotlivým projektům.
- chcete svým agentům odpovídat z telefonu, když si odskočíte.

**Pravděpodobně není pro vás, pokud:**

- raději pracujete na jednom úkolu od začátku do konce.
- pracujete v jediném projektu a málokdy přepínáte.
- nepoužíváte CLI agentů nebo dáváte přednost aplikacím, jako je Cursor nebo Claude Desktop.
- při vývoji nevyužijete pracovní postupy ani automatizace.
- chcete hostovanou službu, která bude spouštět vaše agenty bez instalace aplikace.

Pokud vám to připadá užitečné, ⭐ pomůže dalším vývojářům Kangentic najít.

## Instalace

```bash
npx kangentic
```

Tento příkaz stáhne nejnovější vydání pro vaši platformu z [GitHub Releases](https://github.com/Kangentic/kangentic/releases/latest), nainstaluje ho a otevře. Aplikace se pak aktualizuje sama. Instalační programy jsou také na stránce vydání, pokud je raději spustíte sami.

Můžete také použít správce balíčků. Aplikace se i potom v obou případech aktualizuje sama.

```bash
brew install kangentic/tap/kangentic   # macOS
winget install Kangentic.Kangentic     # Windows
```

**Požadavky**

- Windows x64, macOS 13 nebo novější na Apple Silicon nebo Intel, případně Linux x64 nebo arm64 (`.deb` nebo `.rpm`).
- Node.js 20 nebo novější pro `npx` a Git 2.26 nebo novější.
- Alespoň jedno [podporované CLI agenta](#supported-agents), nainstalované a přihlášené.

Uživatelé WSL instalují verzi pro Windows a jako prostředí terminálu si mohou vybrat distribuci WSL. CLI agenta nainstalované uvnitř distribuce se v ní spouští, když jeho cestu nastavíte na kopii v dané distribuci. Samotný projekt ponechte na jednotce Windows. Jednotlivé platformy popisuje [instalační příručka](https://www.kangentic.com/guide/installation/).

## Jak to funguje

1. **Nakonfigurujte si nástěnku.** Ponechte výchozí sloupce nebo je upravte a vyberte agenta a režim oprávnění, se kterými každý z nich poběží.
2. **Vytvořte úkol.** Zadejte název a prompt, nebo úkol importujte z GitHub Issues, GitHub Projects, Azure DevOps, Asana, Jira, Linear, Trello, GitLab nebo z trezoru Obsidian.
3. **Spusťte ho přetažením.** Kangentic vytvoří pracovní strom, použije režim oprávnění daného sloupce a spustí agenta.
4. **Sledujte, jak píše kód.** Sledujte agenta v jeho živém terminálu, odpovězte, když se zeptá, a po dokončení přetáhněte kartu dál.

<a name="supported-agents"></a>
## Podporovaní agenti

[Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex CLI](https://developers.openai.com/codex/cli), [Gemini CLI](https://github.com/google-gemini/gemini-cli), [Cursor CLI](https://cursor.com/docs/cli/overview), [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started), [Grok Build](https://github.com/xai-org/grok-build), [Antigravity CLI](https://antigravity.google/docs/cli/getting-started), [Goose CLI](https://github.com/aaif-goose/goose), [OpenCode](https://opencode.ai/docs), [Kilo CLI](https://kilo.ai/docs/cli), [Aider](https://aider.chat/), [Qwen Code](https://github.com/QwenLM/qwen-code), [Kimi Code](https://github.com/MoonshotAI/kimi-code), [Factory Droid](https://docs.factory.ai/cli/getting-started/overview), [Warp (Oz CLI)](https://docs.warp.dev/reference/cli/cli) a [Ollama](https://ollama.com) pro místní modely jako jednokolový chat.

Pokračování po restartu, nástroje MCP pro nástěnku a předání historie dalšímu agentovi závisí na konkrétním CLI. Viz [co jednotliví agenti podporují](https://www.kangentic.com/features/agent-orchestration/#supported-agents).

## Jazyky

Rozhraní Kangentic je k dispozici ve všech jazycích uvedených v horní části této stránky. Jazyk změníte v Settings > Language a Kangentic se v něm restartuje. Překlady jsou strojové a lze k nim posílat opravy. Postup opravy vysvětluje stránka [Překlady](../docs/contributing/translations.md).

## Data a soukromí

Vaše nástěnky, úkoly a přepisy zůstávají v místní databázi SQLite. CLI agentů se připojují ke svým poskytovatelům pod vašimi vlastními účty, stejně jako ve vašem terminálu.

Vydaná sestavení ve výchozím nastavení odesílají anonymní události o používání (Umami) a hlášení o chybách (Sentry). Události o používání nikdy neobsahují text úkolů, prompty ani kód. Nastavením `KANGENTIC_TELEMETRY=0` vypnete obojí, nastavením `KANGENTIC_ERROR_REPORTING=0` jen hlášení o chybách. V aplikaci pro to žádný přepínač není. Aplikace také na GitHubu kontroluje aktualizace a oznámení. Úplný seznam najdete v [zásadách ochrany osobních údajů](https://www.kangentic.com/privacy/).

## Dokumentace

Začněte [rychlým startem](https://www.kangentic.com/getting-started/) a pokračujte [dokumentací](https://www.kangentic.com/overview/) ke sloupcům, automatizacím, pracovním postupům, serveru MCP a konfiguraci.

## Vývoj

Sestavení ze zdrojového kódu vyžaduje Node.js 22.14 nebo novější, případně 24 nebo novější.

```bash
git clone https://github.com/Kangentic/kangentic.git
cd kangentic
npm install
npm start
```

## Přispívání

Strukturu projektu, testy a konvence popisuje [CONTRIBUTING.md](../CONTRIBUTING.md). Přispěvatelé podepisují [CLA](../CLA.md) před sloučením svého prvního pull requestu.

## Podpora

- [GitHub Discussions](https://github.com/Kangentic/kangentic/discussions) pro dotazy a návrhy funkcí
- [GitHub Issues](https://github.com/Kangentic/kangentic/issues) pro hlášení chyb
- [support@kangentic.com](mailto:support@kangentic.com), pokud nechcete psát veřejně

Pokud chcete nahlásit problém se zabezpečením, postupujte podle [SECURITY.md](../SECURITY.md).

## Licence

[AGPL-3.0](../LICENSE). O komerční licenci napište na licensing@kangentic.com.
