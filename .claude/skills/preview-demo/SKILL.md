---
name: preview-demo
description: Open web demo scenes live in the Kangentic browser, running as a visitor sees them, before anything ships. Builds the demo from this checkout, or serves the build a preview run made. Use to look at a new or changed demo scene, in its own card or at a demo refresh's approval stop, and optionally on its real kangentic.com page. NOT for the desktop app (use /preview).
allowed-tools: Read, Grep, Bash(npm:*), Bash(npx:*), Bash(node:*), Bash(git:*), Bash(gh:*), PowerShell, TaskStop, mcp__kangentic__kangentic_browser_open_pane, mcp__kangentic__kangentic_browser_navigate, mcp__kangentic__kangentic_browser_screenshot, mcp__kangentic__kangentic_browser_list_panes, mcp__kangentic__kangentic_browser_close_pane
argument-hint: "[scene ...] [--site]"
---

# Preview the web demo

Shows demo scenes playing, which stills cannot. It publishes nothing and changes nothing in the repository.

**Arguments:** $ARGUMENTS

- `<scene>`: a scene name from `tests/captures/scenes.ts`. Any number.
- `--site`: also show the scenes on their kangentic.com pages. See "On its real page".

## 1. Pick the scenes

With none named, open the ones this branch changed. Read `git diff origin/main...HEAD -- tests/captures/scenes.ts` and the uncommitted diff of the same file, and take every entry that was added or edited. When the change is in the sample data or `demo/` instead, take the scenes that show it. If it shows everywhere (the sidebar, a board card), open `board` and say that every figure like it changes too. Name the scenes you picked and why.

In a refresh card, take the scenes `npm run demo:compare` listed.

## 2. Get the build

- **In a scene's own card:** `npm run build:demo`.
- **In a refresh card, never build.** This checkout comes from `main`, so a build of it shows app code no release has. Serve the bytes that would be published, from the preview run:
  `gh run download <runId> --repo Kangentic/kangentic -n demo-poster-set -D .kangentic/demo-compare/<runId>/build`

## 3. Serve it

Run this with `run_in_background`, and keep the comment at its end. Without it the board shows this card as working for as long as the server lives.

- This checkout's build: `npm run demo:serve # --kangentic-no-activity-hold`
- A downloaded build: `node demo/measure.mjs --serve --dist=.kangentic/demo-compare/<runId>/build/demo # --kangentic-no-activity-hold`. Not through `npm run`: PowerShell can drop the bare `--`, and the server would then show this checkout's build

Its output names the address, such as `http://127.0.0.1:55701/demo/` (`/kangentic/` for a downloaded build). Note the background task's id: it is how the server is stopped.

The server reads the folder on every request. After another `npm run build:demo` the same address shows the new build on a reload, so do not start a second server.

## 4. Open them

The page is `<address>stage.html?view=<scene>&theme=rust&loop=1`. `loop=1` is how the site's figures run, and `theme=clay` is the light one.

1. Open the first with `kangentic_browser_open_pane`, `purpose: "for-user"`.
2. Take one screenshot. If it shows the demo's error card, fix that before you show anyone.
3. Check each other scene the same way with `kangentic_browser_navigate`, then go back to the first.
4. Leave the pane alone after that. While you drive it, the owner's clicks do not reach the page.

Give the owner a list: each scene's name, its full address, and one line on what to look for. The card has one browser pane, so the addresses are how they get to the rest.

## 5. Stop it

Tell the owner once that the preview stays up until they are done, and that saying so stops it.

- Never stop a server or close a pane the owner is using. Stop it when they say they are done, or when this card is finished with their answer.
- Stop only the server you started, with `TaskStop` and the id you noted, then `kangentic_browser_close_pane`.
- A server does not outlive this session. Before you say one is up, load its address.

## On its real page

Only with `--site`, or when the owner asks. It shows a figure in its page's column, with the site's own poster under it.

**Use a throwaway clone, never the owner's kangentic.com checkout.** `npm run sync:figures` leaves a set alone when its version matches the demo's, so a local set installed there would stay, and the next deploy from that checkout would ship it.

```
gh repo clone Kangentic/kangentic.com .kangentic/demo-site
npm install --prefix .kangentic/demo-site --no-audit --no-fund
```

When the clone is already there from an earlier look, `git -C .kangentic/demo-site pull` instead.

The frames and the posters are pointed at the local demo separately:

- **Frames** follow `PUBLIC_DEMO_ORIGIN`.
- **Posters do not.** The site finds a set by app version, so it would install the released one, and a figure would change as its frame loads. Install the local set by hand. In a refresh card it is the run's `demo-poster-zip`. In a scene's own card it is `npm run demo:posters`, which shoots every scene in both themes. Without it, say that the posters are the released ones. A scene the released set does not have fails its page.

In PowerShell, with the address from step 3, the first line and then the second with `run_in_background`:

```powershell
$env:PUBLIC_DEMO_ORIGIN='<address>'; Push-Location .kangentic/demo-site; node scripts/sync-figures.mjs --zip '<absolute path of the zip>'; Pop-Location
$env:PUBLIC_DEMO_ORIGIN='<address>'; Set-Location .kangentic/demo-site; npx astro dev --port <free port> # --kangentic-no-activity-hold
```

Find the pages with this, in Bash: `git -C .kangentic/demo-site grep -n "scene=\"<scene>\"" -- src`. A page at `src/content/docs/features/changes.mdx` is at `http://localhost:<port>/features/changes/`, with no `/docs`. A new scene is on no page yet, so say so: the kangentic.com card places it. Stop this server the same way, by its own id.
