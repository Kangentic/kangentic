## Breaking Changes

- The Repository folder import source is removed. A saved Repository folder source stops listing and importing, and the cards it already imported stay on the board. To keep importing, add a Script source in its place. ([#965](https://github.com/Kangentic/kangentic/pull/965))

## What's New

- Agent Monitor, Knowledge Graph, Usage, Find, Announcements and Settings moved from the title bar's icons to a rail on the left that shows each one's name, and Announcements now opens as a page. ([#1005](https://github.com/Kangentic/kangentic/pull/1005))
- Every agent column has a built-in Send first message row, first under On task enter. You can reword the message a task's first agent opens on, or turn it off. ([#965](https://github.com/Kangentic/kangentic/pull/965))
- A Script import source lists the items a command of yours prints as JSON in the Backlog's Import dialog. ([#965](https://github.com/Kangentic/kangentic/pull/965))
- Kangentic now keeps your computer from going to sleep on its own while an agent is running, and lets it sleep once none is. Turn it off in Settings > Performance > Stay awake. ([#996](https://github.com/Kangentic/kangentic/pull/996))
- The board page is calmer: the selected project is a rounded tile, the Command Terminal dims the board without blurring it, and the bottom panel folds to a thin strip until the project's first session starts. ([#1006](https://github.com/Kangentic/kangentic/pull/1006))
- An account at its usage limit now sorts last under Automatic order, shows Limit reached in place of Switch to, and cannot be switched to. ([#1001](https://github.com/Kangentic/kangentic/pull/1001))

## Bug Fixes

- The base branch list opened empty for a project folder that git does not trust. It now shows git's own refusal. ([#1007](https://github.com/Kangentic/kangentic/issues/1007))
- The Changes panel stopped updating on its own for some project folders on Windows. ([#1008](https://github.com/Kangentic/kangentic/issues/1008))
- A task's Browser froze after its page closed itself, such as a compose window after Send, and agents could no longer reach it. ([#1010](https://github.com/Kangentic/kangentic/pull/1010))
- Claude tasks resumed after a restart did not start on Linux until retried. ([#999](https://github.com/Kangentic/kangentic/issues/999))
- A setting you change while running on a second Claude account, such as the model, a permission rule, a plugin or the status line, now stays on that account instead of reverting at its next start. ([#1000](https://github.com/Kangentic/kangentic/pull/1000))
- Moving a running session to another account could cut a reply off. The moved session is now told it changed accounts, and a task's artifact links say which account holds each one. ([#1003](https://github.com/Kangentic/kangentic/pull/1003))
- Signing in again on the default account said the sign-in did not finish when it had. ([#982](https://github.com/Kangentic/kangentic/issues/982))
- Adding an account with the login the default account held kept a duplicate and showed the default as signed out. ([#981](https://github.com/Kangentic/kangentic/issues/981))
- Kangentic and its terminals now stay at full speed on a Mac while an agent works in the background. ([#995](https://github.com/Kangentic/kangentic/pull/995))
- The Knowledge Graph index kept restarting on a Mac while Kangentic was in the background, so search, conversation views and a task's commit list were unavailable for minutes. ([#991](https://github.com/Kangentic/kangentic/issues/991))
- Claude did not start from a long task prompt on some Windows computers, and the card said the prompt was too long. ([#992](https://github.com/Kangentic/kangentic/issues/992))
- Codex never started on some Windows computers, and its terminal said the system cannot find the file specified. ([#983](https://github.com/Kangentic/kangentic/issues/983))
- Antigravity 1.5.19 sessions showed no model, context or cost on their cards. ([#987](https://github.com/Kangentic/kangentic/issues/987))
- A task waiting for room in a column with an agent limit lost the column's message if Kangentic quit, crashed or was paused first, so its card never moved on. ([#990](https://github.com/Kangentic/kangentic/pull/990))
- The leftover processes list named an npm dev server "node (..)" on Windows instead of its package. ([#989](https://github.com/Kangentic/kangentic/pull/989))
