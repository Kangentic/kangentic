<!-- readme-translation source-blob=261a3f50a461ba8a89aa7bdc36b0d99f1783e7c3 -->
> Ceci est une traduction automatique de [README.md](../README.md) à la révision `261a3f5`. La version anglaise fait foi.

<p align="center">
  <a href="https://www.kangentic.com"><img src="https://raw.githubusercontent.com/Kangentic/branding/main/resources/web/logo.png" alt="Logo de Kangentic" width="96" /></a>
</p>

<h1 align="center">Kangentic</h1>

<p align="center">
  <strong>Faites glisser une carte. Un agent démarre.</strong><br />
  Un environnement de développement agentique pour les agents de codage IA.
</p>

<p align="center">
  <a href="https://github.com/Kangentic/kangentic/releases/latest"><img src="https://img.shields.io/github/v/release/Kangentic/kangentic?style=flat-square" alt="Dernière version" /></a>
  <a href="https://www.npmjs.com/package/kangentic"><img src="https://img.shields.io/npm/v/kangentic?style=flat-square" alt="Version npm" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square" alt="Licence AGPL-3.0" /></a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://kangentic.github.io/kangentic/readme/board-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="https://kangentic.github.io/kangentic/readme/board-light.png" />
      <img src="https://kangentic.github.io/kangentic/readme/board-dark.png" alt="Le tableau Kangentic avec des tâches dans To Do, Planning, Executing et Code Review. Chaque carte en cours d'exécution affiche le dernier message de son agent, et le terminal de l'agent sélectionné est ouvert sous le tableau. Ouvre la démo en ligne." width="900" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">Démo en ligne</a> |
  <a href="https://www.kangentic.com/getting-started/">Démarrage rapide</a> |
  <a href="https://www.kangentic.com/overview/">Documentation</a>
</p>

<!-- language-switcher -->
<p align="center">
  <a href="../README.md">English</a> |
  <a href="README.zh-CN.md">中文(简体)</a> |
  <a href="README.zh-TW.md">中文(繁體)</a> |
  Français |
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

## Ce que fait Kangentic

Un agent de codage peut mener une tâche seul, et les arborescences de travail git permettent d'en exécuter plusieurs à la fois. La limite, c'est alors vous : quel agent attend une réponse, lequel a terminé, et où est passée chaque branche. Kangentic réunit toutes les sessions sur un seul tableau et signale celles qui ont besoin de vous.

### Pilotez vos agents depuis un seul tableau

- **Un seul tableau, tous les agents.** Chaque carte affiche son modèle, la part utilisée de la fenêtre de contexte et le dernier message de l'agent, avec un repère sur celles qui ont besoin de vous.
- **Kangentic Mobile.** Associez votre téléphone une seule fois, puis suivez vos agents, répondez à la question sur laquelle l'un d'eux s'est arrêté et examinez son diff loin de votre bureau. La connexion est chiffrée de bout en bout, via le relais de Kangentic ou un relais que vous hébergez. Téléchargez l'application sur l'[App Store](https://apps.apple.com/app/kangentic/id6794952339) ou [Google Play](https://play.google.com/store/apps/details?id=com.kangentic.mobile).
- **Seize CLI d'agents.** Planifiez avec Claude Code et développez avec Codex, ou utilisez une seule CLI partout. Kangentic exécute les CLI que vous avez déjà, avec les identifiants que vous avez déjà configurés. Pas de clé API, pas de proxy, pas de compte Kangentic.
- **Des agents sur un hôte distant.** Placez un projet sur une machine Linux accessible via SSH : son dépôt, ses agents, ses builds et ses tests s'y exécutent. Le tableau reste sur votre ordinateur, et les agents continuent de travailler si la connexion est coupée ou après que vous avez quitté l'application. Consultez [Hôtes distants SSH](https://www.kangentic.com/features/ssh-remote-hosts/) pour la configuration et les limites.
- **Tous les projets au même endroit.** Chaque dépôt a son propre tableau, et l'Agent Monitor affiche les agents en cours d'exécution dans l'ensemble des dépôts.
- **Revue sur le tableau.** Le panneau Changes affiche le diff et l'historique des commits de chaque tâche. Une pull request liée sur GitHub ou Azure DevOps indique son état et si elle est prête à être fusionnée.
- **Gratuit et open source.** AGPL-3.0, avec toutes les fonctionnalités incluses et aucune offre payante.

### Adaptez le workflow

- **Colonnes.** Renommez, ajoutez et reconfigurez des colonnes jusqu'à ce que le tableau corresponde à votre façon de livrer. Chaque colonne a son propre agent, son modèle, son niveau d'effort et son mode d'autorisation. La configuration est commitée avec le dépôt dans `kangentic.json` : vos coéquipiers obtiennent ainsi le même tableau, tandis que les tâches et les sessions d'agent restent sur la machine de chacun.
- **Automatisations.** Lorsqu'une tâche entre dans une colonne, que son agent termine un tour ou que la tâche quitte la colonne, celle-ci peut envoyer à l'agent un message ou une commande slash, exécuter un script, appeler un webhook, vous envoyer une notification ou déplacer la tâche vers la colonne suivante. Une condition en langage courant, vérifiée par un agent, détermine si une étape s'exécute.
- **Workflows.** Donnez un brief à l'agent de workflow, passez en revue les tâches liées qu'il planifie, puis appuyez sur Start. Chaque tâche démarre lorsque les tâches qu'elle attend atteignent Done, et un même workflow peut couvrir plusieurs projets.
- **Des agents qui agissent sur le tableau.** Le serveur MCP de Kangentic permet à un agent en cours d'exécution de créer des tâches, de déplacer sa propre carte, de rechercher dans les conversations passées et d'envoyer un message à l'agent d'une autre tâche. Une règle écrite dans un prompt peut ainsi faire avancer le travail.

## Est-ce fait pour vous ?

**Kangentic vous convient si vous :**

- exécutez plusieurs agents de codage à la fois et ne savez plus lequel vous attend.
- jonglez avec des tâches réparties entre plusieurs projets ou clients et voulez voir tous les agents dans une seule vue.
- voulez combiner Claude Code, Codex et d'autres CLI avec des abonnements que vous payez déjà.
- avez un workflow en plusieurs étapes et voulez personnaliser ses agents et ses automatisations pour chaque projet.
- voulez répondre à vos agents depuis votre téléphone lorsque vous vous absentez.

**Kangentic ne vous convient probablement pas si vous :**

- préférez travailler sur une tâche à la fois, du début à la fin.
- travaillez dans un seul projet et en changez rarement.
- n'utilisez pas de CLI d'agents, ou préférez des applications comme Cursor ou Claude Desktop.
- n'avez pas besoin de workflows ni d'automatisations dans votre façon de développer.
- voulez un service hébergé pour exécuter vos agents, sans application à installer.

Si ce projet vous semble utile, une ⭐ aide d'autres développeurs à découvrir Kangentic.

## Installation

```bash
npx kangentic
```

Cette commande télécharge la dernière version pour votre plateforme depuis [GitHub Releases](https://github.com/Kangentic/kangentic/releases/latest), l'installe et l'ouvre. L'application se met ensuite à jour automatiquement. Les programmes d'installation sont également disponibles sur la page des versions si vous préférez en lancer un vous-même.

Vous pouvez aussi utiliser votre gestionnaire de paquets. Dans les deux cas, l'application se met toujours à jour automatiquement.

```bash
brew install kangentic/tap/kangentic   # macOS
winget install Kangentic.Kangentic     # Windows
```

**Prérequis**

- Windows x64, macOS 13 ou version ultérieure sur Apple Silicon ou Intel, ou Linux x64 ou arm64 (`.deb` ou `.rpm`).
- Node.js 20 ou version ultérieure pour `npx`, et Git 2.26 ou version ultérieure.
- Au moins une [CLI d'agent prise en charge](#supported-agents), installée et connectée à votre compte.

Les utilisateurs de WSL installent la version Windows et peuvent choisir une distribution WSL comme shell du terminal. Une CLI d'agent installée dans une distribution s'y exécute lorsque vous définissez son chemin sur la copie de la distribution. Conservez le projet lui-même sur un lecteur Windows. Le [guide d'installation](https://www.kangentic.com/guide/installation/) couvre chaque plateforme.

## Fonctionnement

1. **Configurez votre tableau.** Conservez les colonnes par défaut ou modifiez-les, et choisissez l'agent et le mode d'autorisation que chacune utilise.
2. **Créez une tâche.** Donnez-lui un titre et un prompt, ou importez-en une depuis GitHub Issues, GitHub Projects, Azure DevOps, Asana, Jira, Linear, Trello, GitLab ou un coffre Obsidian.
3. **Faites glisser pour exécuter.** Kangentic crée l'arborescence de travail, applique le mode d'autorisation de la colonne et démarre l'agent.
4. **Regardez-le coder.** Suivez l'agent en direct dans son terminal, répondez à ses questions et faites glisser la carte vers la suite lorsqu'il a terminé.

<a name="supported-agents"></a>
## Agents pris en charge

[Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex CLI](https://developers.openai.com/codex/cli), [Gemini CLI](https://github.com/google-gemini/gemini-cli), [Cursor CLI](https://cursor.com/docs/cli/overview), [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started), [Grok Build](https://github.com/xai-org/grok-build), [Antigravity CLI](https://antigravity.google/docs/cli/getting-started), [Goose CLI](https://github.com/aaif-goose/goose), [OpenCode](https://opencode.ai/docs), [Kilo CLI](https://kilo.ai/docs/cli), [Aider](https://aider.chat/), [Qwen Code](https://github.com/QwenLM/qwen-code), [Kimi Code](https://github.com/MoonshotAI/kimi-code), [Factory Droid](https://docs.factory.ai/cli/getting-started/overview), [Warp (Oz CLI)](https://docs.warp.dev/reference/cli/cli) et [Ollama](https://ollama.com) pour les modèles locaux, sous forme de chat à un seul tour.

La reprise après un redémarrage, les outils MCP du tableau et la transmission de l'historique à l'agent suivant dépendent de la CLI. Consultez [ce que chaque agent prend en charge](https://www.kangentic.com/features/agent-orchestration/#supported-agents).

## Langues

L'interface de Kangentic est disponible dans chacune des langues indiquées en haut de cette page. Changez de langue sous Settings > Language, et Kangentic redémarre dans la langue choisie. Les traductions sont produites automatiquement et ouvertes à la relecture, et [Traductions](../docs/contributing/translations.md) explique comment en corriger une.

## Données et confidentialité

Vos tableaux, tâches et transcriptions restent dans une base de données SQLite locale. Les CLI d'agents contactent leurs propres fournisseurs avec vos propres comptes, comme elles le feraient dans votre terminal.

Les builds de version publiée envoient par défaut des événements d'utilisation anonymes (Umami) et des rapports d'erreurs (Sentry). Les événements d'utilisation ne contiennent jamais de texte de tâche, de prompts ni de code. Définissez `KANGENTIC_TELEMETRY=0` pour désactiver les deux, ou `KANGENTIC_ERROR_REPORTING=0` pour désactiver uniquement les rapports d'erreurs. Il n'existe pas d'option dans l'application. L'application interroge également GitHub pour vérifier les mises à jour et les annonces. Consultez la [politique de confidentialité](https://www.kangentic.com/privacy/) pour la liste complète.

## Documentation

Commencez par le [démarrage rapide](https://www.kangentic.com/getting-started/), puis consultez la [documentation](https://www.kangentic.com/overview/) pour les colonnes, les automatisations, les workflows, le serveur MCP et la configuration.

## Développement

La compilation à partir des sources nécessite Node.js 22.14 ou ultérieur, ou 24 ou ultérieur.

```bash
git clone https://github.com/Kangentic/kangentic.git
cd kangentic
npm install
npm start
```

## Contribuer

Consultez [CONTRIBUTING.md](../CONTRIBUTING.md) pour la structure du projet, les tests et les conventions. Les contributeurs signent un [CLA](../CLA.md) avant la fusion de leur première pull request.

## Assistance

- [GitHub Discussions](https://github.com/Kangentic/kangentic/discussions) pour les questions et les demandes de fonctionnalités
- [GitHub Issues](https://github.com/Kangentic/kangentic/issues) pour les rapports de bugs
- [support@kangentic.com](mailto:support@kangentic.com) si vous préférez ne pas publier publiquement

Pour signaler un problème de sécurité, consultez [SECURITY.md](../SECURITY.md).

## Licence

[AGPL-3.0](../LICENSE). Pour une licence commerciale, écrivez à licensing@kangentic.com.
