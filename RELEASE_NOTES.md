## Features
- The Changes panel can stage, unstage and discard files, and send comments on picked diff lines to the task's agent. Staged is now a group inside Working instead of its own scope, and a saved Staged default opens Working. ([#1044](https://github.com/Kangentic/kangentic/pull/1044))
- A finished task shows how long its agent worked and how long it waited on you, with a timeline on the Route card, and the Usage dashboard shows average waiting time beside average active time. ([#1043](https://github.com/Kangentic/kangentic/pull/1043))
- The Usage dashboard's Background card is a total with a bar split by job and a ranked legend, and no longer leaves a job alone on a second row. ([#1042](https://github.com/Kangentic/kangentic/pull/1042))

## Fixes
- A task on an SSH host did not start its agent, saying the task already had a terminal running there. ([#1051](https://github.com/Kangentic/kangentic/issues/1051))
- A Claude task on an SSH host sat without starting and its card never said why. When Claude refuses to skip permissions as root, the card now says to use another mode or another host user. ([#1046](https://github.com/Kangentic/kangentic/issues/1046))
- An agent that asks you to sign in or act in the Browser pane no longer locks the page while it waits, so you can click and type in it. `kangentic_browser_wait` is capped at 45 seconds per call. ([#1054](https://github.com/Kangentic/kangentic/pull/1054))
- A Claude login whose plan ran out kept taking new sessions and background runs. It now shows No subscription with Claude's words, its sessions continue on the next account with room, and a check turn brings it back once the plan works again. ([#1037](https://github.com/Kangentic/kangentic/pull/1037))
- A plan that lapsed after its last turn read as working and could be ranked first. Switch to no longer flips Order to Manual: under Automatic it keeps the chosen account first until it is full, refused, signed out or removed. ([#1038](https://github.com/Kangentic/kangentic/pull/1038))
- A project folder that was moved or is on a drive that is not connected now says so when a task starts and in the Changes panel, instead of showing a git error. ([#1048](https://github.com/Kangentic/kangentic/pull/1048))
- A task's pull request link could disappear when the GitHub CLI's answer could not be read. ([#1045](https://github.com/Kangentic/kangentic/issues/1045))
- Claude did not start from a long task prompt on some Windows computers, and the card said the prompt was too long. ([#992](https://github.com/Kangentic/kangentic/issues/992))
- The Knowledge Graph index kept restarting on a Mac while Kangentic was in the background. ([#991](https://github.com/Kangentic/kangentic/issues/991))
- A file pasted from your phone or dropped on a terminal while a permission prompt is open is refused, instead of being taken as the prompt's answer. ([#1031](https://github.com/Kangentic/kangentic/pull/1031))
- The Pull request section in the Changes panel no longer shows two spinners while a check runs, and its open-link icon matches the chevron's size and line. ([#1050](https://github.com/Kangentic/kangentic/pull/1050))
- A Done move whose worktree folder was busy retries its removal while the app runs, instead of leaving the folder behind. ([#1040](https://github.com/Kangentic/kangentic/pull/1040))
- Release notes on the Updates page no longer lose sections to a stray or nested HTML comment. ([#1035](https://github.com/Kangentic/kangentic/pull/1035))
- Changes and Show in folder are translated in the task dialogs. ([#1044](https://github.com/Kangentic/kangentic/pull/1044))

## Other
- Machine-drafted translations for 6,172 untranslated interface strings across the language catalogs, corrected for meaning and marked for review. ([#1052](https://github.com/Kangentic/kangentic/pull/1052))
- The terminal drops its workarounds for a Claude Code fullscreen scrolling bug that Claude Code 2.1.334 no longer shows. ([#1041](https://github.com/Kangentic/kangentic/pull/1041))
- Error reports say more and send less noise: why a worktree add failed, a late session id's output, a slow shell, a hidden Mac, a capture the OS CPU limit stopped, the earlier session's agents in the low-memory count, and a scheduling gap a process reported. ([#1048](https://github.com/Kangentic/kangentic/pull/1048), [#1049](https://github.com/Kangentic/kangentic/pull/1049), [#1040](https://github.com/Kangentic/kangentic/pull/1040), [#1039](https://github.com/Kangentic/kangentic/pull/1039), [#1033](https://github.com/Kangentic/kangentic/pull/1033), [#1032](https://github.com/Kangentic/kangentic/pull/1032))
- Stale probe scripts retired, and the release run sweeps their branches and workflow runs. ([#1036](https://github.com/Kangentic/kangentic/pull/1036))
- Release tooling folds in what the v0.67.0 release run turned up. ([ba266f5](https://github.com/Kangentic/kangentic/commit/ba266f5d361a542fa45ee337abb29f98bf24ac24))
- Tests and docs follow each change above.
