<!-- readme-translation source-blob=261a3f50a461ba8a89aa7bdc36b0d99f1783e7c3 -->
> Ez a(z) [README.md](../README.md) gépi fordítása a(z) `261a3f5` változat alapján. Az angol nyelvű változat az irányadó.

<p align="center">
  <a href="https://www.kangentic.com"><img src="https://raw.githubusercontent.com/Kangentic/branding/main/resources/web/logo.png" alt="Kangentic logó" width="96" /></a>
</p>

<h1 align="center">Kangentic</h1>

<p align="center">
  <strong>Áthúz egy kártyát. Elindul egy ügynök.</strong><br />
  Ügynökalapú fejlesztői környezet AI kódolóügynökökhöz.
</p>

<p align="center">
  <a href="https://github.com/Kangentic/kangentic/releases/latest"><img src="https://img.shields.io/github/v/release/Kangentic/kangentic?style=flat-square" alt="Legújabb kiadás" /></a>
  <a href="https://www.npmjs.com/package/kangentic"><img src="https://img.shields.io/npm/v/kangentic?style=flat-square" alt="npm-verzió" /></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square" alt="AGPL-3.0 licenc" /></a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://kangentic.github.io/kangentic/readme/board-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="https://kangentic.github.io/kangentic/readme/board-light.png" />
      <img src="https://kangentic.github.io/kangentic/readme/board-dark.png" alt="A Kangentic tábla a To Do, Planning, Executing és Code Review oszlopokban lévő feladatokkal. Minden futó kártya az ügynöke legutóbbi üzenetét mutatja, a kijelölt ügynök terminálja pedig a tábla alatt van megnyitva. Megnyitja az élő demót." width="900" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://kangentic.github.io/kangentic/">Élő demó</a> |
  <a href="https://www.kangentic.com/getting-started/">Gyors kezdés</a> |
  <a href="https://www.kangentic.com/overview/">Dokumentáció</a>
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
  <a href="README.cs.md">Čeština</a> |
  Magyar
</p>
<!-- /language-switcher -->

## Mire való?

Egy kódolóügynök önállóan is végig tud vinni egy feladatot, a git worktree-k révén pedig egyszerre több is futhat. Innentől Ön a szűk keresztmetszet: melyik ügynök vár promptra, melyik végzett, és hová kerültek az egyes ágak. A Kangentic egyetlen táblára teszi az összes munkamenetet, és megjelöli azokat, amelyeknek Önre van szükségük.

### Ügynökök futtatása egyetlen tábláról

- **Egy tábla, minden ügynök.** Minden kártya mutatja a modellt, a kontextusablak kihasználtságát és az ügynök legutóbbi üzenetét, és jelölés látható azokon, amelyeknek Önre van szükségük.
- **Kangentic Mobile.** Egyszer kell párosítania a telefonját, utána az íróasztalától távol is ránézhet az ügynökökre, megválaszolhatja a kérdést, amelynél valamelyik megállt, és átnézheti a diffjét. A kapcsolat végpontok között titkosított, és a Kangentic továbbítószerverén vagy egy saját üzemeltetésűn keresztül működik. Letölthető az [App Store](https://apps.apple.com/app/kangentic/id6794952339) vagy a [Google Play](https://play.google.com/store/apps/details?id=com.kangentic.mobile) áruházból.
- **Tizenhat ügynök-CLI.** Tervezzen a Claude Code-dal és fejlesszen a Codexszel, vagy használja mindenhol ugyanazt a CLI-t. A Kangentic a már meglévő CLI-ket futtatja a már beállított hitelesítő adatokkal. Nem kell API-kulcs, proxy vagy Kangentic-fiók.
- **Ügynökök távoli gépen.** Helyezzen el egy projektet egy SSH-n keresztül elérhető Linux-gépen, és a hozzá tartozó repó, ügynökök, buildek és tesztek ott futnak. A tábla a saját számítógépén marad, az ügynökök pedig akkor is tovább dolgoznak, ha megszakad a kapcsolat, vagy ha kilép az alkalmazásból. A beállítást és a korlátokat az [SSH-s távoli gépek](https://www.kangentic.com/features/ssh-remote-hosts/) oldal ismerteti.
- **Minden projekt egy helyen.** Minden repó saját táblát kap, az Agent Monitor pedig az összes táblán futó ügynököket mutatja.
- **Átnézés a táblán.** A Changes panel megjeleníti az egyes feladatok diffjét és commitelőzményeit. A csatolt GitHub- vagy Azure DevOps-beli pull request mutatja az állapotát, és azt, hogy készen áll-e az egyesítésre.
- **Ingyenes és nyílt forráskódú.** AGPL-3.0 licencű, minden funkciót tartalmaz, és nincs fizetős csomagja.

### A munkafolyamat kialakítása

- **Oszlopok.** Nevezze át, bővítse és kösse át az oszlopokat, amíg a tábla nem illeszkedik ahhoz, ahogyan Ön szállítja a szoftvert. Minden oszlopnak saját ügynöke, modellje, erőfeszítési szintje és engedélyezési módja van. A beállítás a repóval együtt commitolható a `kangentic.json` fájlban, így a csapattársak ugyanazt a táblát kapják, a feladatok és az ügynök-munkamenetek viszont mindenkinek a saját gépén maradnak.
- **Automatizálások.** Amikor egy feladat belép egy oszlopba, amikor az ügynöke befejez egy kört, vagy amikor a feladat elhagyja az oszlopot, az oszlop üzenetet vagy perjeles parancsot küldhet az ügynöknek, szkriptet futtathat, webhookot hívhat, értesítheti Önt, vagy áthelyezheti a feladatot a következő oszlopba. Egy hétköznapi nyelven megfogalmazott, ügynök által ellenőrzött feltétel dönti el, hogy egy lépés lefut-e.
- **Munkafolyamatok.** Adjon rövid leírást a munkafolyamat-ügynöknek, nézze át az általa megtervezett, összekapcsolt feladatokat, és nyomja meg a Start gombot. Minden feladat akkor indul el, amikor azok a feladatok, amelyekre vár, elérik a Done oszlopot, és egy munkafolyamat több projektre is kiterjedhet.
- **A táblát kezelő ügynökök.** A Kangentic MCP-kiszolgálója révén egy futó ügynök feladatokat hozhat létre, áthelyezheti a saját kártyáját, kereshet a korábbi beszélgetésekben, és üzenhet egy másik feladat ügynökének, így egy promptba írt szabály is továbbviheti a munkát.

## Önnek való?

**Jó választás, ha Ön:**

- egyszerre több kódolóügynököt futtat, és nem tudja követni, melyik vár Önre.
- több projekt vagy ügyfél feladatai között egyensúlyoz, és minden ügynököt egy nézetben szeretne látni.
- a Claude Code-ot, a Codexet és más CLI-ket vegyesen használná a már kifizetett előfizetéseivel.
- többlépéses munkafolyamattal dolgozik, és projektenként szeretné testre szabni az ügynökeit és az automatizálásait.
- a telefonjáról szeretne válaszolni az ügynökeinek, amikor nincs a gépnél.

**Valószínűleg nem Önnek való, ha Ön:**

- szívesebben dolgozik egyszerre egy feladaton, az elejétől a végéig.
- egyetlen projekten dolgozik, és ritkán vált.
- nem használ ügynök-CLI-ket, vagy jobban kedveli az olyan alkalmazásokat, mint a Cursor vagy a Claude Desktop.
- nem veszi hasznát munkafolyamatoknak vagy automatizálásoknak a fejlesztés során.
- üzemeltetett szolgáltatással szeretné futtatni az ügynökeit, telepítendő alkalmazás nélkül.

Ha hasznosnak találja, egy ⭐ segít más fejlesztőknek rátalálni a Kangenticre.

## Telepítés

```bash
npx kangentic
```

Ez letölti a platformjának megfelelő legújabb kiadást a [GitHub Releases](https://github.com/Kangentic/kangentic/releases/latest) oldalról, telepíti, majd megnyitja. Az alkalmazás ezután magától frissül. A telepítők a kiadások oldalán is megtalálhatók, ha inkább saját maga futtatná valamelyiket.

Vagy használja a csomagkezelőjét. Az alkalmazás bármelyik után is magától frissül.

```bash
brew install kangentic/tap/kangentic   # macOS
winget install Kangentic.Kangentic     # Windows
```

**Követelmények**

- Windows x64, macOS 13 vagy újabb Apple Silicon vagy Intel processzorral, illetve Linux x64 vagy arm64 (`.deb` vagy `.rpm`).
- Node.js 20 vagy újabb az `npx` használatához, valamint Git 2.26 vagy újabb.
- Legalább egy [támogatott ügynök-CLI](#supported-agents), telepítve és bejelentkezve.

A WSL-felhasználók a Windows-verziót telepítik, és WSL-disztribúciót is választhatnak terminálhéjként. A disztribúcióban telepített ügynök-CLI ott fut, ha az elérési útját a disztribúcióban lévő példányra állítja. Magát a projektet tartsa Windows-meghajtón. A [telepítési útmutató](https://www.kangentic.com/guide/installation/) minden platformra kitér.

## Hogyan működik?

1. **Állítsa be a tábláját.** Tartsa meg az alapértelmezett oszlopokat, vagy alakítsa át őket, és válassza ki, melyik milyen ügynökkel és engedélyezési móddal fusson.
2. **Hozzon létre egy feladatot.** Adjon meg egy címet és egy promptot, vagy importáljon egy feladatot innen: GitHub Issues, GitHub Projects, Azure DevOps, Asana, Jira, Linear, Trello, GitLab vagy egy Obsidian-tároló.
3. **Húzza át a futtatáshoz.** A Kangentic létrehozza a worktree-t, alkalmazza az oszlop engedélyezési módját, és elindítja az ügynököt.
4. **Nézze, ahogy kódol.** Kövesse az ügynököt az élő termináljában, válaszoljon, amikor kérdez, és húzza tovább a kártyát, amikor elkészült.

<a name="supported-agents"></a>
## Támogatott ügynökök

[Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex CLI](https://developers.openai.com/codex/cli), [Gemini CLI](https://github.com/google-gemini/gemini-cli), [Cursor CLI](https://cursor.com/docs/cli/overview), [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/cli-getting-started), [Grok Build](https://github.com/xai-org/grok-build), [Antigravity CLI](https://antigravity.google/docs/cli/getting-started), [Goose CLI](https://github.com/aaif-goose/goose), [OpenCode](https://opencode.ai/docs), [Kilo CLI](https://kilo.ai/docs/cli), [Aider](https://aider.chat/), [Qwen Code](https://github.com/QwenLM/qwen-code), [Kimi Code](https://github.com/MoonshotAI/kimi-code), [Factory Droid](https://docs.factory.ai/cli/getting-started/overview), [Warp (Oz CLI)](https://docs.warp.dev/reference/cli/cli), valamint az [Ollama](https://ollama.com) a helyi modellekhez, egykörös csevegésként.

Az újraindítás utáni folytatás, az MCP-s táblaeszközök és az előzmények átadása a következő ügynöknek a CLI-től függ. Lásd: [mit támogatnak az egyes ügynökök](https://www.kangentic.com/features/agent-orchestration/#supported-agents).

## Nyelvek

A Kangentic felülete az oldal tetején felsorolt összes nyelven elérhető. A nyelvet a Settings > Language alatt módosíthatja, a Kangentic pedig az új nyelven indul újra. A fordítások géppel készültek, és bárki átnézheti őket; a [Fordítások](../docs/contributing/translations.md) oldal ismerteti, hogyan javítható egy fordítás.

## Adatok és adatvédelem

A táblái, feladatai és átiratai egy helyi SQLite-adatbázisban maradnak. Az ügynök-CLI-k az Ön saját fiókjaival érik el a saját szolgáltatóikat, ugyanúgy, ahogy a terminálban tennék.

A kiadott buildek alapértelmezés szerint névtelen használati eseményeket (Umami) és hibajelentéseket (Sentry) küldenek. A használati események soha nem tartalmaznak feladatszöveget, promptot vagy kódot. A `KANGENTIC_TELEMETRY=0` beállítással mindkettő kikapcsolható, a `KANGENTIC_ERROR_REPORTING=0` beállítással pedig csak a hibajelentések. Az alkalmazásban nincs erre kapcsoló. Az alkalmazás a GitHubon is ellenőrzi a frissítéseket és a közleményeket. A teljes listát az [adatvédelmi szabályzat](https://www.kangentic.com/privacy/) tartalmazza.

## Dokumentáció

Kezdje a [gyors kezdéssel](https://www.kangentic.com/getting-started/), majd folytassa a [dokumentációval](https://www.kangentic.com/overview/), amely az oszlopokat, az automatizálásokat, a munkafolyamatokat, az MCP-kiszolgálót és a konfigurációt ismerteti.

## Fejlesztés

A forráskódból való buildeléshez Node.js 22.14 vagy újabb, illetve 24 vagy újabb szükséges.

```bash
git clone https://github.com/Kangentic/kangentic.git
cd kangentic
npm install
npm start
```

## Közreműködés

A projekt felépítését, a teszteket és a konvenciókat a [CONTRIBUTING.md](../CONTRIBUTING.md) ismerteti. A közreműködők az első pull requestjük egyesítése előtt aláírnak egy [CLA](../CLA.md)-t.

## Támogatás

- [GitHub Discussions](https://github.com/Kangentic/kangentic/discussions) a kérdésekhez és funkciókérésekhez
- [GitHub Issues](https://github.com/Kangentic/kangentic/issues) a hibajelentésekhez
- [support@kangentic.com](mailto:support@kangentic.com), ha inkább nem írna nyilvánosan

Biztonsági probléma bejelentéséhez lásd: [SECURITY.md](../SECURITY.md).

## Licenc

[AGPL-3.0](../LICENSE). Kereskedelmi licencért írjon a licensing@kangentic.com címre.
