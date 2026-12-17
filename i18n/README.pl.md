<!-- readme-translation source-blob=261a3f50a461ba8a89aa7bdc36b0d99f1783e7c3 -->
> To jest tłumaczenie maszynowe pliku [README.md](../README.md) w wersji `261a3f5`. Wersją kanoniczną jest wersja angielska.

<p align="center">
  <a href="https://www.kangentic.com"><img src="https://raw.githubusercontent.com/Kangentic/branding/main/resources/web/logo.png" alt="Logo Kangentic" width="96" /></a>
</p>

<h1 align="center">Kangentic</h1>

<p align="center">
  <strong>Przeciągasz kartę. Agent rusza.</strong><br />
  Agentowe środowisko programistyczne dla agentów AI piszących kod.
</p>

<p align="center">
  <a href="https://github.com/Kangentic/kangentic/releases/latest"><img src="https://img.shields.io/github/v/release/Kangentic/kangentic?style=flat-square" alt="Najnowsze wydanie" /></a>
  <a href="https://www.npmjs.com/package/kangentic"><img src="https://img.shields.io/npm/v/kangentic?style=flat-square" alt="Wersja npm" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square" alt="Licencja AGPL-3.0" /></a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://kangentic.github.io/kangentic/readme/board-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="https://kangentic.github.io/kangentic/readme/board-light.png" />
      <img src="https://kangentic.github.io/kangentic/readme/board-dark.png" alt="Tablica Kangentic z zadaniami w kolumnach To Do, Planning, Executing i Code Review. Każda karta z działającym agentem pokazuje jego ostatnią wiadomość, a pod tablicą otwarty jest terminal wybranego agenta. Otwiera demo na żywo." width="900" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">Demo na żywo</a> |
  <a href="https://www.kangentic.com/getting-started/">Szybki start</a> |
  <a href="https://www.kangentic.com/overview/">Dokumentacja</a>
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
  Polski |
  <a href="README.cs.md">Čeština</a> |
  <a href="README.hu.md">Magyar</a>
</p>
<!-- /language-switcher -->

## Do czego służy

Agent kodujący potrafi samodzielnie poprowadzić zadanie, a drzewa robocze Git pozwalają uruchomić kilku agentów naraz. Ograniczeniem stajesz się wtedy Ty: musisz wiedzieć, który agent czeka na polecenie, który skończył i gdzie trafiła każda gałąź. Kangentic umieszcza wszystkie sesje na jednej tablicy i oznacza te, które wymagają Twojej uwagi.

### Uruchamiaj agentów z jednej tablicy

- **Jedna tablica, wszyscy agenci.** Każda karta pokazuje model, stopień wykorzystania okna kontekstu i ostatnią wypowiedź agenta, a karty wymagające Twojej uwagi są oznaczone.
- **Kangentic Mobile.** Sparuj telefon raz, a potem sprawdzaj agentów, odpowiadaj na pytanie, na którym któryś się zatrzymał, i przeglądaj jego diff z dala od biurka. Połączenie jest szyfrowane end-to-end i przechodzi przez serwer pośredniczący Kangentic lub Twój własny. Pobierz z [App Store](https://apps.apple.com/app/kangentic/id6794952339) lub [Google Play](https://play.google.com/store/apps/details?id=com.kangentic.mobile).
- **Szesnaście agentowych CLI.** Planuj z Claude Code i buduj z Codex albo używaj wszędzie jednego CLI. Kangentic uruchamia CLI, które już masz, z poświadczeniami, które już masz skonfigurowane. Bez klucza API, bez proxy, bez konta Kangentic.
- **Agenci na zdalnym hoście.** Umieść projekt na maszynie z systemem Linux dostępnej przez SSH, a jego repozytorium, agenci, kompilacje i testy będą działać właśnie tam. Tablica pozostaje na Twoim komputerze, a agenci pracują dalej mimo zerwanego połączenia lub po zamknięciu aplikacji. Konfigurację i ograniczenia opisuje strona [Zdalne hosty SSH](https://www.kangentic.com/features/ssh-remote-hosts/).
- **Wszystkie projekty w jednym miejscu.** Każde repozytorium ma własną tablicę, a Agent Monitor pokazuje agentów działających we wszystkich repozytoriach.
- **Przegląd na tablicy.** Panel Changes pokazuje diff i historię commitów każdego zadania. Powiązany pull request w GitHub lub Azure DevOps pokazuje swój stan i to, czy jest gotowy do scalenia.
- **Darmowy i open source.** Licencja AGPL-3.0, wszystkie funkcje w zestawie i żadnego płatnego planu.

### Dopasuj przepływ pracy

- **Kolumny.** Zmieniaj nazwy kolumn, dodawaj je i przestawiaj ich powiązania, aż tablica będzie odpowiadać temu, jak dostarczasz oprogramowanie. Każda kolumna ma własnego agenta, model, poziom wysiłku i tryb uprawnień. Konfiguracja jest commitowana razem z repozytorium w pliku `kangentic.json`, więc zespół dostaje tę samą tablicę, a zadania i sesje agentów pozostają na komputerze każdej osoby.
- **Automatyzacje.** Gdy zadanie trafia do kolumny, gdy jego agent kończy turę lub gdy zadanie opuszcza kolumnę, kolumna może wysłać agentowi wiadomość lub polecenie z ukośnikiem, uruchomić skrypt, wywołać webhook, powiadomić Cię lub przenieść zadanie do następnej kolumny. O tym, czy krok zostanie wykonany, decyduje warunek zapisany zwykłymi słowami i sprawdzany przez agenta.
- **Przepływy pracy.** Przekaż agentowi przepływu pracy opis, przejrzyj zaplanowane przez niego powiązane zadania i naciśnij Start. Każde zadanie rusza, gdy zadania, na które czeka, trafią do kolumny Done, a jeden przepływ pracy może obejmować kilka projektów.
- **Agenci, którzy obsługują tablicę.** Serwer MCP w Kangentic pozwala działającemu agentowi tworzyć zadania, przenosić własną kartę, przeszukiwać wcześniejsze rozmowy i wysyłać wiadomości do agenta innego zadania, więc reguła zapisana w prompcie może posuwać pracę naprzód.

## Czy to narzędzie dla Ciebie?

**Sprawdzi się, jeśli:**

- uruchamiasz kilku agentów kodujących naraz i gubisz się w tym, który na Ciebie czeka.
- żonglujesz zadaniami w kilku projektach lub u kilku klientów i chcesz widzieć wszystkich agentów w jednym widoku.
- chcesz łączyć Claude Code, Codex i inne CLI w ramach planów, za które już płacisz.
- masz wieloetapowy przepływ pracy i chcesz dostosować jego agentów i automatyzacje do każdego projektu.
- chcesz odpowiadać agentom z telefonu, gdy odchodzisz od komputera.

**Raczej się nie sprawdzi, jeśli:**

- wolisz pracować nad jednym zadaniem naraz, od początku do końca.
- pracujesz w jednym projekcie i rzadko się przełączasz.
- nie używasz agentowych CLI lub wolisz aplikacje takie jak Cursor czy Claude Desktop.
- nie potrzebujesz przepływów pracy ani automatyzacji w swoim sposobie programowania.
- chcesz hostowanej usługi, która uruchamia agentów bez instalowania aplikacji.

Jeśli wygląda to na przydatne narzędzie, ⭐ pomoże innym programistom znaleźć Kangentic.

## Instalacja

```bash
npx kangentic
```

To polecenie pobiera najnowsze wydanie dla Twojej platformy z [GitHub Releases](https://github.com/Kangentic/kangentic/releases/latest), instaluje je i otwiera. Później aplikacja aktualizuje się sama. Instalatory są też dostępne na stronie wydań, jeśli wolisz uruchomić instalator samodzielnie.

Możesz też użyć menedżera pakietów. W obu przypadkach aplikacja nadal aktualizuje się sama.

```bash
brew install kangentic/tap/kangentic   # macOS
winget install Kangentic.Kangentic     # Windows
```

**Wymagania**

- Windows x64, macOS 13 lub nowszy na Apple Silicon lub Intel albo Linux x64 lub arm64 (`.deb` lub `.rpm`).
- Node.js 20 lub nowszy dla `npx` oraz Git 2.26 lub nowszy.
- Co najmniej jedno [obsługiwane agentowe CLI](#supported-agents), zainstalowane i zalogowane.

Użytkownicy WSL instalują wersję dla systemu Windows i mogą wybrać dystrybucję WSL jako powłokę terminala. Agentowe CLI zainstalowane w dystrybucji działa w niej, gdy ustawisz jego ścieżkę na kopię z tej dystrybucji. Sam projekt trzymaj na dysku systemu Windows. [Przewodnik instalacji](https://www.kangentic.com/guide/installation/) omawia każdą platformę.

## Jak to działa

1. **Skonfiguruj tablicę.** Zachowaj domyślne kolumny lub je zmień, a potem wybierz agenta i tryb uprawnień dla każdej z nich.
2. **Utwórz zadanie.** Nadaj mu tytuł i wpisz prompt albo zaimportuj zadanie z GitHub Issues, GitHub Projects, Azure DevOps, Asana, Jira, Linear, Trello, GitLab lub magazynu Obsidian.
3. **Przeciągnij, aby uruchomić.** Kangentic tworzy drzewo robocze, stosuje tryb uprawnień kolumny i uruchamia agenta.
4. **Obserwuj, jak koduje.** Śledź agenta w jego terminalu na żywo, odpowiadaj, gdy pyta, i przeciągnij kartę dalej, gdy skończy.

<a name="supported-agents"></a>
## Obsługiwani agenci

[Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex CLI](https://developers.openai.com/codex/cli), [Gemini CLI](https://github.com/google-gemini/gemini-cli), [Cursor CLI](https://cursor.com/docs/cli/overview), [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started), [Grok Build](https://github.com/xai-org/grok-build), [Antigravity CLI](https://antigravity.google/docs/cli/getting-started), [Goose CLI](https://github.com/aaif-goose/goose), [OpenCode](https://opencode.ai/docs), [Kilo CLI](https://kilo.ai/docs/cli), [Aider](https://aider.chat/), [Qwen Code](https://github.com/QwenLM/qwen-code), [Kimi Code](https://github.com/MoonshotAI/kimi-code), [Factory Droid](https://docs.factory.ai/cli/getting-started/overview), [Warp (Oz CLI)](https://docs.warp.dev/reference/cli/cli) oraz [Ollama](https://ollama.com) dla modeli lokalnych w formie jednoturowego czatu.

Wznawianie po ponownym uruchomieniu, narzędzia MCP do obsługi tablicy i przekazywanie historii następnemu agentowi zależą od CLI. Zobacz, [co obsługuje każdy agent](https://www.kangentic.com/features/agent-orchestration/#supported-agents).

## Języki

Interfejs Kangentic jest dostępny w każdym języku wymienionym u góry tej strony. Język zmienisz w Settings > Language, a Kangentic uruchomi się w nim ponownie. Tłumaczenia są maszynowe i otwarte na poprawki, a strona [Tłumaczenia](../docs/contributing/translations.md) wyjaśnia, jak je poprawić.

## Dane i prywatność

Twoje tablice, zadania i transkrypcje pozostają w lokalnej bazie danych SQLite. Agentowe CLI łączą się z własnymi dostawcami przez Twoje konta, tak jak w Twoim terminalu.

Kompilacje wydań domyślnie wysyłają anonimowe zdarzenia użycia (Umami) i raporty o błędach (Sentry). Zdarzenia użycia nigdy nie zawierają treści zadań, promptów ani kodu. Ustaw `KANGENTIC_TELEMETRY=0`, aby wyłączyć jedno i drugie, lub `KANGENTIC_ERROR_REPORTING=0`, aby wyłączyć tylko raporty o błędach. W aplikacji nie ma takiego przełącznika. Aplikacja sprawdza też GitHub pod kątem aktualizacji i ogłoszeń. Pełną listę zawiera [polityka prywatności](https://www.kangentic.com/privacy/).

## Dokumentacja

Zacznij od [szybkiego startu](https://www.kangentic.com/getting-started/), a potem przejdź do [dokumentacji](https://www.kangentic.com/overview/), która opisuje kolumny, automatyzacje, przepływy pracy, serwer MCP i konfigurację.

## Programowanie

Kompilacja ze źródeł wymaga Node.js 22.14 lub nowszego albo 24 lub nowszego.

```bash
git clone https://github.com/Kangentic/kangentic.git
cd kangentic
npm install
npm start
```

## Współtworzenie

Strukturę projektu, testy i konwencje opisuje [CONTRIBUTING.md](../CONTRIBUTING.md). Współtwórcy podpisują [CLA](../CLA.md), zanim ich pierwszy pull request zostanie scalony.

## Wsparcie

- [GitHub Discussions](https://github.com/Kangentic/kangentic/discussions): pytania i propozycje funkcji
- [GitHub Issues](https://github.com/Kangentic/kangentic/issues): zgłoszenia błędów
- [support@kangentic.com](mailto:support@kangentic.com), jeśli wolisz nie pisać publicznie

Aby zgłosić problem z bezpieczeństwem, zobacz [SECURITY.md](../SECURITY.md).

## Licencja

[AGPL-3.0](../LICENSE). W sprawie licencji komercyjnej napisz na adres licensing@kangentic.com.
