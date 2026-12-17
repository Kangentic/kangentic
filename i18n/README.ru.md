<!-- readme-translation source-blob=261a3f50a461ba8a89aa7bdc36b0d99f1783e7c3 -->
> Это машинный перевод [README.md](../README.md) на момент `261a3f5`. Канонической является версия на английском языке.

<p align="center">
  <a href="https://www.kangentic.com"><img src="https://raw.githubusercontent.com/Kangentic/branding/main/resources/web/logo.png" alt="Логотип Kangentic" width="96" /></a>
</p>

<h1 align="center">Kangentic</h1>

<p align="center">
  <strong>Перетащите карточку. Агент начнет работу.</strong><br />
  Агентная среда разработки для ИИ-агентов, пишущих код.
</p>

<p align="center">
  <a href="https://github.com/Kangentic/kangentic/releases/latest"><img src="https://img.shields.io/github/v/release/Kangentic/kangentic?style=flat-square" alt="Последний выпуск" /></a>
  <a href="https://www.npmjs.com/package/kangentic"><img src="https://img.shields.io/npm/v/kangentic?style=flat-square" alt="Версия npm" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square" alt="Лицензия AGPL-3.0" /></a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://kangentic.github.io/kangentic/readme/board-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="https://kangentic.github.io/kangentic/readme/board-light.png" />
      <img src="https://kangentic.github.io/kangentic/readme/board-dark.png" alt="Доска Kangentic с задачами в столбцах To Do, Planning, Executing и Code Review. На каждой карточке с работающим агентом показано его последнее сообщение, а под доской открыт терминал выбранного агента. Открывает живую демоверсию." width="900" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">Живая демоверсия</a> |
  <a href="https://www.kangentic.com/getting-started/">Краткое руководство</a> |
  <a href="https://www.kangentic.com/overview/">Документация</a>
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
  Русский |
  <a href="README.pt-BR.md">Português (Brasil)</a> |
  <a href="README.tr.md">Türkçe</a> |
  <a href="README.pl.md">Polski</a> |
  <a href="README.cs.md">Čeština</a> |
  <a href="README.hu.md">Magyar</a>
</p>
<!-- /language-switcher -->

## Что делает Kangentic

Агент для написания кода может самостоятельно вести задачу, а рабочие деревья Git позволяют запускать несколько агентов одновременно. Тогда ограничением становитесь вы: нужно помнить, какой агент ждет ответа, какой закончил работу и куда делась каждая ветвь. Kangentic собирает все сеансы на одной доске и отмечает те, которым нужны вы.

### Управляйте агентами с одной доски

- **Одна доска для всех агентов.** На каждой карточке видны модель, заполненность контекстного окна и последнее сообщение агента, а карточки, требующие вашего внимания, отмечены.
- **Kangentic Mobile.** Выполните сопряжение с телефоном один раз, а затем следите за агентами, отвечайте на вопрос, на котором агент остановился, и просматривайте его diff вдали от рабочего стола. Соединение защищено сквозным шифрованием и проходит через ретранслятор Kangentic или ваш собственный. Приложение доступно в [App Store](https://apps.apple.com/app/kangentic/id6794952339) и [Google Play](https://play.google.com/store/apps/details?id=com.kangentic.mobile).
- **Шестнадцать CLI агентов.** Планируйте с Claude Code и пишите код с Codex или используйте один CLI везде. Kangentic запускает уже установленные у вас CLI с уже настроенными учетными данными. Без ключа API, без прокси, без учетной записи Kangentic.
- **Агенты на удаленном узле.** Разместите проект на компьютере с Linux, доступном по SSH, и его репозиторий, агенты, сборки и тесты будут работать там. Доска остается на вашем компьютере, а агенты продолжают работу при обрыве соединения и после выхода из приложения. Сведения о настройке и ограничениях см. в разделе [Удаленные узлы SSH](https://www.kangentic.com/features/ssh-remote-hosts/).
- **Все проекты в одном месте.** У каждого репозитория своя доска, а Agent Monitor показывает агентов, работающих во всех репозиториях.
- **Проверка кода на доске.** На панели Changes показаны diff и история коммитов каждой задачи. Для связанного pull request в GitHub или Azure DevOps видно его состояние и готовность к слиянию.
- **Бесплатно и с открытым кодом.** Лицензия AGPL-3.0, все функции включены, платного тарифа нет.

### Настройте рабочий процесс

- **Столбцы.** Переименовывайте, добавляйте и перенастраивайте столбцы, пока доска не будет соответствовать вашему процессу выпуска. У каждого столбца свои агент, модель, уровень усилий и режим разрешений. Настройки фиксируются вместе с репозиторием в `kangentic.json`, поэтому коллеги получают такую же доску, а задачи и сеансы агентов остаются на компьютере каждого участника.
- **Автоматизации.** Когда задача попадает в столбец, когда ее агент завершает ход или когда задача покидает столбец, столбец может отправить агенту сообщение или слеш-команду, запустить скрипт, вызвать веб-перехватчик, уведомить вас или переместить задачу в следующий столбец. Условие, записанное обычными словами и проверяемое агентом, определяет, выполняется ли шаг.
- **Рабочие процессы.** Дайте агенту рабочего процесса краткое описание, проверьте запланированные им связанные задачи и нажмите Start. Каждая задача запускается, когда задачи, которых она ожидает, попадают в Done, а один рабочий процесс может охватывать несколько проектов.
- **Агенты, работающие с доской.** MCP-сервер Kangentic позволяет работающему агенту создавать задачи, перемещать собственную карточку, искать по прошлым беседам и писать агенту другой задачи, поэтому правило, записанное в промпте, может продвигать работу дальше.

## Подходит ли вам Kangentic?

**Kangentic вам подойдет, если вы:**

- запускаете несколько агентов для написания кода одновременно и теряете из виду, какой из них ждет вас.
- ведете задачи в нескольких проектах или для нескольких клиентов и хотите видеть всех агентов в одном представлении.
- хотите сочетать Claude Code, Codex и другие CLI на тарифах, за которые уже платите.
- используете многоэтапный рабочий процесс и хотите настраивать его агентов и автоматизации для каждого проекта.
- хотите отвечать агентам с телефона, когда отходите от компьютера.

**Kangentic вам, скорее всего, не подойдет, если вы:**

- предпочитаете работать над одной задачей за раз, от начала до конца.
- работаете в одном проекте и редко переключаетесь.
- не используете CLI агентов или предпочитаете такие приложения, как Cursor или Claude Desktop.
- не нуждаетесь в рабочих процессах или автоматизациях при разработке.
- хотите, чтобы агенты работали в размещенной службе, без установки приложения.

Если проект кажется вам полезным, ⭐ поможет другим разработчикам найти Kangentic.

## Установка

```bash
npx kangentic
```

Эта команда скачивает последний выпуск для вашей платформы из [GitHub Releases](https://github.com/Kangentic/kangentic/releases/latest), устанавливает его и открывает. После этого приложение обновляется само. Установщики также есть на странице выпусков, если вы предпочитаете запустить установщик самостоятельно.

Или используйте диспетчер пакетов. После установки любым из них приложение также обновляется само.

```bash
brew install kangentic/tap/kangentic   # macOS
winget install Kangentic.Kangentic     # Windows
```

**Требования**

- Windows x64, macOS 13 или более поздней версии на Apple Silicon или Intel либо Linux x64 или arm64 (`.deb` или `.rpm`).
- Node.js 20 или более поздней версии для `npx` и Git 2.26 или более поздней версии.
- Хотя бы один [поддерживаемый CLI агента](#supported-agents), установленный и с выполненным входом.

Пользователи WSL устанавливают версию для Windows и могут выбрать дистрибутив WSL в качестве оболочки терминала. CLI агента, установленный внутри дистрибутива, работает там, если указать путь к его копии в этом дистрибутиве. Сам проект храните на диске Windows. В [руководстве по установке](https://www.kangentic.com/guide/installation/) описана каждая платформа.

## Как это работает

1. **Настройте доску.** Оставьте столбцы по умолчанию или измените их и выберите агента и режим разрешений для каждого.
2. **Создайте задачу.** Задайте название и промпт или импортируйте задачу из GitHub Issues, GitHub Projects, Azure DevOps, Asana, Jira, Linear, Trello, GitLab или хранилища Obsidian.
3. **Перетащите для запуска.** Kangentic создает рабочее дерево, применяет режим разрешений столбца и запускает агента.
4. **Наблюдайте, как он пишет код.** Следите за агентом в его живом терминале, отвечайте на его вопросы и перетащите карточку дальше, когда он закончит.

<a name="supported-agents"></a>
## Поддерживаемые агенты

[Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex CLI](https://developers.openai.com/codex/cli), [Gemini CLI](https://github.com/google-gemini/gemini-cli), [Cursor CLI](https://cursor.com/docs/cli/overview), [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started), [Grok Build](https://github.com/xai-org/grok-build), [Antigravity CLI](https://antigravity.google/docs/cli/getting-started), [Goose CLI](https://github.com/aaif-goose/goose), [OpenCode](https://opencode.ai/docs), [Kilo CLI](https://kilo.ai/docs/cli), [Aider](https://aider.chat/), [Qwen Code](https://github.com/QwenLM/qwen-code), [Kimi Code](https://github.com/MoonshotAI/kimi-code), [Factory Droid](https://docs.factory.ai/cli/getting-started/overview), [Warp (Oz CLI)](https://docs.warp.dev/reference/cli/cli) и [Ollama](https://ollama.com) для локальных моделей в режиме чата с одним ходом.

Возобновление после перезапуска, инструменты доски MCP и передача истории следующему агенту зависят от CLI. См. [возможности, поддерживаемые каждым агентом](https://www.kangentic.com/features/agent-orchestration/#supported-agents).

## Языки

Интерфейс Kangentic доступен на каждом из языков, перечисленных в начале этой страницы. Измените язык в разделе Settings > Language, и Kangentic перезапустится на нем. Переводы выполнены машиной и открыты для проверки, а в разделе [Переводы](../docs/contributing/translations.md) объясняется, как исправить перевод.

## Данные и конфиденциальность

Ваши доски, задачи и расшифровки сеансов остаются в локальной базе данных SQLite. CLI агентов обращаются к своим поставщикам под вашими учетными записями, как и в вашем терминале.

Сборки выпусков по умолчанию отправляют анонимные события использования (Umami) и отчеты об ошибках (Sentry). События использования никогда не содержат текст задач, промпты или код. Задайте `KANGENTIC_TELEMETRY=0`, чтобы отключить и то и другое, или `KANGENTIC_ERROR_REPORTING=0`, чтобы отключить только отчеты об ошибках. Переключателя в приложении нет. Приложение также проверяет GitHub на наличие обновлений и объявлений. Полный список см. в [политике конфиденциальности](https://www.kangentic.com/privacy/).

## Документация

Начните с [краткого руководства](https://www.kangentic.com/getting-started/), затем перейдите к [документации](https://www.kangentic.com/overview/) по столбцам, автоматизациям, рабочим процессам, MCP-серверу и настройке.

## Разработка

Для сборки из исходного кода требуется Node.js 22.14 или более поздней версии либо 24 или более поздней версии.

```bash
git clone https://github.com/Kangentic/kangentic.git
cd kangentic
npm install
npm start
```

## Участие в разработке

Структура проекта, тесты и соглашения описаны в [CONTRIBUTING.md](../CONTRIBUTING.md). Участники подписывают [CLA](../CLA.md) до слияния своего первого pull request.

## Поддержка

- [GitHub Discussions](https://github.com/Kangentic/kangentic/discussions) для вопросов и предложений функций
- [GitHub Issues](https://github.com/Kangentic/kangentic/issues) для отчетов об ошибках
- [support@kangentic.com](mailto:support@kangentic.com), если вы не хотите писать публично

Чтобы сообщить о проблеме безопасности, см. [SECURITY.md](../SECURITY.md).

## Лицензия

[AGPL-3.0](../LICENSE). По вопросам коммерческой лицензии пишите на licensing@kangentic.com.
