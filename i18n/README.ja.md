<!-- readme-translation source-blob=261a3f50a461ba8a89aa7bdc36b0d99f1783e7c3 -->
> これは [README.md](../README.md) の `261a3f5` 時点の機械翻訳です。英語版が正式な版です。

<p align="center">
  <a href="https://www.kangentic.com"><img src="https://raw.githubusercontent.com/Kangentic/branding/main/resources/web/logo.png" alt="Kangentic ロゴ" width="96" /></a>
</p>

<h1 align="center">Kangentic</h1>

<p align="center">
  <strong>カードをドラッグすれば、エージェントが動き出す。</strong><br />
  AI コーディングエージェントのためのエージェント型開発環境です。
</p>

<p align="center">
  <a href="https://github.com/Kangentic/kangentic/releases/latest"><img src="https://img.shields.io/github/v/release/Kangentic/kangentic?style=flat-square" alt="最新リリース" /></a>
  <a href="https://www.npmjs.com/package/kangentic"><img src="https://img.shields.io/npm/v/kangentic?style=flat-square" alt="npm バージョン" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square" alt="AGPL-3.0 ライセンス" /></a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://kangentic.github.io/kangentic/readme/board-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="https://kangentic.github.io/kangentic/readme/board-light.png" />
      <img src="https://kangentic.github.io/kangentic/readme/board-dark.png" alt="To Do、Planning、Executing、Code Review の各列にタスクが並ぶ Kangentic のボード。実行中の各カードにはエージェントの最新メッセージが表示され、選択したエージェントのターミナルがボードの下に開いています。クリックするとライブデモが開きます。" width="900" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">ライブデモ</a> |
  <a href="https://www.kangentic.com/getting-started/">クイックスタート</a> |
  <a href="https://www.kangentic.com/overview/">ドキュメント</a>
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
  日本語 |
  <a href="README.ko.md">한국어</a> |
  <a href="README.ru.md">Русский</a> |
  <a href="README.pt-BR.md">Português (Brasil)</a> |
  <a href="README.tr.md">Türkçe</a> |
  <a href="README.pl.md">Polski</a> |
  <a href="README.cs.md">Čeština</a> |
  <a href="README.hu.md">Magyar</a>
</p>
<!-- /language-switcher -->

## Kangentic でできること

コーディングエージェントは単独でタスクを進められ、Git のワークツリーを使えば複数のエージェントを同時に実行できます。すると、今度は自分自身が限界になります。どのエージェントがプロンプトを待っているのか、どれが完了したのか、各ブランチがどこへ行ったのかを把握しなければなりません。Kangentic は、すべてのセッションを 1 つのボードにまとめ、対応が必要なものに印を付けます。

### 1 つのボードからエージェントを実行する

- **すべてのエージェントを 1 つのボードに。** 各カードには、モデル、コンテキストウィンドウの使用量、エージェントの最新の発言が表示され、対応が必要なものには印が付きます。
- **Kangentic Mobile。** スマートフォンを一度ペアリングすれば、デスクを離れていても、エージェントの状況を確認し、質問で停止しているエージェントに回答し、その差分をレビューできます。接続はエンドツーエンドで暗号化され、Kangentic のリレーまたは自分でホストするリレーを経由します。[App Store](https://apps.apple.com/app/kangentic/id6794952339) または [Google Play](https://play.google.com/store/apps/details?id=com.kangentic.mobile) から入手できます。
- **16 種類のエージェント CLI。** Claude Code で計画して Codex で実装することも、すべてを 1 つの CLI で行うこともできます。Kangentic は、すでにインストールされている CLI を、設定済みの認証情報で実行します。API キーも、プロキシも、Kangentic アカウントも不要です。
- **リモートホスト上のエージェント。** SSH で接続できる Linux マシンにプロジェクトを置くと、そのリポジトリ、エージェント、ビルド、テストはそのマシン上で実行されます。ボードは手元のコンピューターに残り、接続が切れてもアプリを終了しても、エージェントは作業を続けます。セットアップと制限事項については、[SSH リモートホスト](https://www.kangentic.com/features/ssh-remote-hosts/)を参照してください。
- **すべてのプロジェクトを 1 か所に。** リポジトリごとに専用のボードがあり、Agent Monitor には全リポジトリで実行中のエージェントが表示されます。
- **ボード上でレビュー。** Changes パネルには、各タスクの差分とコミット履歴が表示されます。リンクされた GitHub または Azure DevOps の pull request には、その状態と、マージできる状態かどうかが表示されます。
- **無料のオープンソース。** ライセンスは AGPL-3.0 です。すべての機能が含まれ、有料プランはありません。

### ワークフローを組み立てる

- **列。** 列の名前変更、追加、つなぎ替えを行い、自分たちのリリースの進め方にボードを合わせられます。列ごとに、エージェント、モデル、エフォート、権限モードを設定できます。設定は `kangentic.json` としてリポジトリと一緒にコミットされるため、チームメンバーも同じボードを使えます。タスクとエージェントのセッションは各自のマシンに残ります。
- **自動化。** タスクが列に入ったとき、エージェントがターンを終えたとき、またはタスクが列から出るときに、エージェントへのメッセージやスラッシュコマンドの送信、スクリプトの実行、Webhook の呼び出し、ユーザーへの通知、次の列へのタスクの移動を列に行わせることができます。ステップを実行するかどうかは、普通の言葉で書いた条件をエージェントが確認して決まります。
- **ワークフロー。** ワークフローエージェントに概要を伝え、計画されたリンク済みのタスクを確認して、Start を押します。各タスクは、待機対象のタスクが Done に到達すると開始されます。1 つのワークフローを複数のプロジェクトにまたがらせることもできます。
- **ボードを操作するエージェント。** Kangentic の MCP サーバーを使うと、実行中のエージェントがタスクの作成、自分のカードの移動、過去の会話の検索、別のタスクのエージェントへのメッセージ送信を行えます。そのため、プロンプトに書いたルールで作業を先へ進められます。

## Kangentic が向いている人

**次のような場合に適しています。**

- 複数のコーディングエージェントを同時に実行し、どれが自分の対応を待っているのかわからなくなる。
- 複数のプロジェクトやクライアントのタスクを並行して進めており、すべてのエージェントを 1 つの画面で見たい。
- Claude Code、Codex、その他の CLI を、すでに支払っているプランで組み合わせて使いたい。
- 複数のステップからなるワークフローがあり、エージェントと自動化をプロジェクトごとにカスタマイズしたい。
- 席を外しているときに、スマートフォンからエージェントに回答したい。

**次のような場合には、おそらく適していません。**

- 一度に 1 つのタスクを、最初から最後まで進めたい。
- 1 つのプロジェクトで作業しており、ほとんど切り替えない。
- エージェント CLI を使わない、または Cursor や Claude Desktop のようなアプリの方が好みである。
- 自分の開発の進め方では、ワークフローや自動化を使う場面がない。
- アプリをインストールせずに、ホスト型サービスでエージェントを実行したい。

役に立ちそうだと感じたら、⭐ を付けていただくと、ほかの開発者が Kangentic を見つけやすくなります。

## インストール

```bash
npx kangentic
```

このコマンドは、お使いのプラットフォーム向けの最新リリースを [GitHub Releases](https://github.com/Kangentic/kangentic/releases/latest) からダウンロードし、インストールして起動します。以降、アプリは自動的に更新されます。インストーラーを自分で実行したい場合は、リリースページからも入手できます。

パッケージマネージャーも使用できます。どちらでインストールしても、アプリは自動的に更新されます。

```bash
brew install kangentic/tap/kangentic   # macOS
winget install Kangentic.Kangentic     # Windows
```

**要件**

- Windows x64、macOS 13 以降 (Apple Silicon または Intel)、または Linux x64 / arm64 (`.deb` または `.rpm`)。
- `npx` を使う場合は Node.js 20 以降、および Git 2.26 以降。
- インストールとサインインが済んでいる、1 つ以上の[対応エージェント CLI](#supported-agents)。

WSL を使用している場合は、Windows 版をインストールし、ターミナルのシェルとして WSL ディストリビューションを選択できます。ディストリビューション内にインストールしたエージェント CLI は、そのパスをディストリビューション側の CLI に設定すると、ディストリビューション内で実行されます。プロジェクト自体は Windows ドライブに置いてください。各プラットフォームの詳細は、[インストールガイド](https://www.kangentic.com/guide/installation/)で説明しています。

## 使い方の流れ

1. **ボードを設定する。** 既定の列をそのまま使うか、作り変えて、それぞれの列で実行するエージェントと権限モードを選びます。
2. **タスクを作成する。** タイトルとプロンプトを入力するか、GitHub Issues、GitHub Projects、Azure DevOps、Asana、Jira、Linear、Trello、GitLab、または Obsidian の保管庫からインポートします。
3. **ドラッグして実行する。** Kangentic がワークツリーを作成し、列の権限モードを適用して、エージェントを起動します。
4. **コーディングを見守る。** ライブターミナルでエージェントの動きを追い、質問されたら回答し、完了したらカードを次へドラッグします。

<a name="supported-agents"></a>
## 対応エージェント

[Claude Code](https://docs.anthropic.com/en/docs/claude-code)、[Codex CLI](https://developers.openai.com/codex/cli)、[Gemini CLI](https://github.com/google-gemini/gemini-cli)、[Cursor CLI](https://cursor.com/docs/cli/overview)、[GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started)、[Grok Build](https://github.com/xai-org/grok-build)、[Antigravity CLI](https://antigravity.google/docs/cli/getting-started)、[Goose CLI](https://github.com/aaif-goose/goose)、[OpenCode](https://opencode.ai/docs)、[Kilo CLI](https://kilo.ai/docs/cli)、[Aider](https://aider.chat/)、[Qwen Code](https://github.com/QwenLM/qwen-code)、[Kimi Code](https://github.com/MoonshotAI/kimi-code)、[Factory Droid](https://docs.factory.ai/cli/getting-started/overview)、[Warp (Oz CLI)](https://docs.warp.dev/reference/cli/cli)、およびローカルモデルを単一ターンのチャットとして使うための [Ollama](https://ollama.com) に対応しています。

再起動後の再開、MCP のボードツール、次のエージェントへの履歴の引き継ぎに対応しているかどうかは、CLI によって異なります。[各エージェントの対応状況](https://www.kangentic.com/features/agent-orchestration/#supported-agents)を参照してください。

## 言語

Kangentic のインターフェイスは、このページの上部に記載されている各言語で利用できます。Settings > Language で変更すると、Kangentic がその言語で再起動します。翻訳は機械によるもので、レビューを受け付けています。修正方法は[翻訳](../docs/contributing/translations.md)で説明しています。

## データとプライバシー

ボード、タスク、トランスクリプトは、ローカルの SQLite データベースに保存されます。エージェント CLI は、ターミナルで使うときと同じように、ユーザー自身のアカウントでそれぞれのプロバイダーに接続します。

リリースビルドは、既定で匿名の使用状況イベント (Umami) とエラーレポート (Sentry) を送信します。使用状況イベントに、タスクのテキスト、プロンプト、コードが含まれることはありません。両方を無効にするには `KANGENTIC_TELEMETRY=0` を、エラーレポートのみを無効にするには `KANGENTIC_ERROR_REPORTING=0` を設定します。アプリ内に切り替え設定はありません。また、アプリは GitHub で更新とお知らせを確認します。完全な一覧については、[プライバシーポリシー](https://www.kangentic.com/privacy/)を参照してください。

## ドキュメント

まず[クイックスタート](https://www.kangentic.com/getting-started/)を読み、次に列、自動化、ワークフロー、MCP サーバー、構成に関する[ドキュメント](https://www.kangentic.com/overview/)に進んでください。

## 開発

ソースからビルドするには、Node.js 22.14 以降、または 24 以降が必要です。

```bash
git clone https://github.com/Kangentic/kangentic.git
cd kangentic
npm install
npm start
```

## コントリビューション

プロジェクトの構造、テスト、規約については、[CONTRIBUTING.md](../CONTRIBUTING.md) を参照してください。コントリビューターは、最初の pull request がマージされる前に [CLA](../CLA.md) に署名します。

## サポート

- 質問と機能リクエスト: [GitHub Discussions](https://github.com/Kangentic/kangentic/discussions)
- バグ報告: [GitHub Issues](https://github.com/Kangentic/kangentic/issues)
- 公開の場に投稿したくない場合: [support@kangentic.com](mailto:support@kangentic.com)

セキュリティの問題を報告するには、[SECURITY.md](../SECURITY.md) を参照してください。

## ライセンス

[AGPL-3.0](../LICENSE)。商用ライセンスについては、licensing@kangentic.com までメールでお問い合わせください。
