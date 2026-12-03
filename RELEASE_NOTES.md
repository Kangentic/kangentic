## Features
- The Changes panel no longer offers to publish a branch whose changes are already in its base, such as one whose pull request was squash-merged, and its Changes button drops the not-pushed badge. A task showing the project folder now says so with a Project folder chip. ([#1057](https://github.com/Kangentic/kangentic/pull/1057))
- Outline document and share links are recognised as task artifacts, with Outline's logo. ([#1063](https://github.com/Kangentic/kangentic/pull/1063))

## Fixes
- Sign-in pages in the Browser pane no longer open the Windows "Choose a passkey" dialog by themselves. A passkey you ask for still works. ([#1082](https://github.com/Kangentic/kangentic/pull/1082))
- A dictation that takes too long to finish now keeps the words shown while you spoke, instead of failing. ([#1077](https://github.com/Kangentic/kangentic/issues/1077))
- The Changes panel says when the project or worktree folder is not a git repository, instead of showing git's error. ([#1076](https://github.com/Kangentic/kangentic/issues/1076))
- A terminal on an SSH host no longer opens without its history after a long session. ([#1078](https://github.com/Kangentic/kangentic/issues/1078))
- After a restart, a task on an SSH host no longer says its agent could not start because a terminal was already running there, while that agent was running. ([#1051](https://github.com/Kangentic/kangentic/issues/1051))
- Codex on an SSH host runs with its hooks again: Kangentic now waits for Codex to answer the hook trust check. ([#1058](https://github.com/Kangentic/kangentic/issues/1058))
- Moving a task to Done no longer warns about lost commits for a branch that was squash-merged without a linked pull request. ([#1065](https://github.com/Kangentic/kangentic/pull/1065))
- Restart to update did nothing on a Mac whose disk was full. The Updates page now says to free up disk space, and the update installs once there is room. ([#1055](https://github.com/Kangentic/kangentic/issues/1055))
- The base branch picker for a project whose folder on an SSH host is not a git repository shows no branches instead of failing. ([#1056](https://github.com/Kangentic/kangentic/pull/1056))

## Other
- Error reports for an agent that failed to start read PowerShell launches and say whether the computer was online, and a worktree a startup retry could not free is counted rather than filed as a defect. ([#1066](https://github.com/Kangentic/kangentic/pull/1066), [#1060](https://github.com/Kangentic/kangentic/pull/1060), [#1061](https://github.com/Kangentic/kangentic/pull/1061))
- Settings > Privacy lists the new dictation and agent start details that error reports carry. ([#1080](https://github.com/Kangentic/kangentic/pull/1080))
- GitHub issue templates send feature ideas to Discussions, one issue per feature or bug. ([3668fcf](https://github.com/Kangentic/kangentic/commit/3668fcf6cdba69fb8205172c641f11909d08c4ff))
- Release and error triage tooling updates. ([30bcde6](https://github.com/Kangentic/kangentic/commit/30bcde63cdb4b2f6dbbfa5f972d0e25cdf1ba2ae), [7516257](https://github.com/Kangentic/kangentic/commit/751625763739964f1055701470cf6c320fb989fa))
