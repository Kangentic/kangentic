## Features

- An Updates page shows the version you run, what is new in the update waiting for you, and earlier releases. Its rail item is always there, and its cloud shows whether an update is downloading or ready. Restart to update waits for working agents to stop, and with Automatic updates on, Kangentic restarts into a downloaded update by itself once no agent is working and the computer has been idle for 15 minutes, unless installing asks for your password. Turn it off in Settings > Behavior or on the Updates page. ([#1028](https://github.com/Kangentic/kangentic/pull/1028))
- A paired phone can send files: paste a screenshot into an agent's terminal, or attach files to a task it creates or edits (needs an updated mobile app). ([#1029](https://github.com/Kangentic/kangentic/pull/1029))
- Agent Monitor, Knowledge Graph, Usage and Announcements open in place in the window, with no close button. ([#1015](https://github.com/Kangentic/kangentic/pull/1015))

## Fixes

- An alert posted by a phone that stayed connected in the background now clears when its task moves on at the desktop (needs an updated mobile app). ([#1030](https://github.com/Kangentic/kangentic/pull/1030), [45ae2c2](https://github.com/Kangentic/kangentic/commit/45ae2c2a32b7b759a62bc942742400b0df34fdb7))
- The Knowledge Graph index could still keep restarting on a Mac while Kangentic was in the background. ([#991](https://github.com/Kangentic/kangentic/issues/991))
- Claude started in a Command Terminal on Windows 10 was never shown as running. ([#1021](https://github.com/Kangentic/kangentic/issues/1021))
- Starting or resuming an agent on Linux sometimes failed when the terminal host did not answer in time. ([#1014](https://github.com/Kangentic/kangentic/issues/1014))
- A pull request pushed under a different branch name never linked to its task in some repositories. ([#1022](https://github.com/Kangentic/kangentic/issues/1022))
- Changing a model or effort setting on an SSH host project could leave the agent paused instead of restarting it. ([#1017](https://github.com/Kangentic/kangentic/issues/1017))
- Clicking while the Changes view was expanding could leave the diff stuck in inline view. ([#1019](https://github.com/Kangentic/kangentic/pull/1019))
- Import Tasks could open one provider's sign-in dialog over another provider's step. ([#1018](https://github.com/Kangentic/kangentic/pull/1018))
- Closing a task window and then the Agent Monitor quickly, as a double Escape does, brought the window back the next time the Monitor opened. ([#1015](https://github.com/Kangentic/kangentic/pull/1015))

## Other

- An agent's screenshot of a Browser pane with an emulated viewport is sized to the pane as it is now, so it is no longer refused after a resize. ([#1016](https://github.com/Kangentic/kangentic/pull/1016))
- Error reports about an agent that started late or never reported its session say what its window showed, and name Codex's startup screens. A Codex notice that waits on you and an Antigravity terminal nobody typed into no longer send one. ([#1014](https://github.com/Kangentic/kangentic/issues/1014), [#1021](https://github.com/Kangentic/kangentic/issues/1021), [#1026](https://github.com/Kangentic/kangentic/pull/1026))
- Error reports name a terminal host that timed out or exited, which term a shell could not run, and split low-memory reports by what started the memory beside a session. ([#1014](https://github.com/Kangentic/kangentic/issues/1014), [#1026](https://github.com/Kangentic/kangentic/pull/1026), [#1027](https://github.com/Kangentic/kangentic/pull/1027))
- Usage analytics count whether Automatic updates is on. ([#1028](https://github.com/Kangentic/kangentic/pull/1028))
- Electron 45.5.0, and newer xterm, Vite, Monaco, Sentry, Recharts, React Flow and other dependencies. ([#1013](https://github.com/Kangentic/kangentic/pull/1013))
- The docs poster check skips terminals a layer covers, and names the terminal each browser scene holds. ([#1012](https://github.com/Kangentic/kangentic/pull/1012))
- The mobile protocol package shipped 0.31.0 (the desktop's time on activity events) and 0.32.0 (file uploads). ([d99d99f](https://github.com/Kangentic/kangentic/commit/d99d99f2f698dec892dd545595565aa70527dc2b), [8640314](https://github.com/Kangentic/kangentic/commit/86403149110771aaf7608fe6fc69846268caf963))
- Release tooling fixes. ([5d27b3e](https://github.com/Kangentic/kangentic/commit/5d27b3e60ffa21383604accac6dc01483a0c318a), [bd0d499](https://github.com/Kangentic/kangentic/commit/bd0d4995f787f227148313d3eb80b52db8391f80))
