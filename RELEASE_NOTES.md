## Features
- Linux updates no longer ask for your password. The new version opens the next time you start Kangentic. The update to this release asks one last time, and so will a rare later one that has to change the installed package ([#1422](https://github.com/Kangentic/kangentic/pull/1422))
- On Linux, an update that crashes before its window opens is dropped, and the version before it opens instead ([#1422](https://github.com/Kangentic/kangentic/pull/1422))
- Kangentic no longer restarts by itself to install an update. On Windows and macOS a downloaded update installs when you quit, and Windows also installs one that is still waiting when you open the app ([#1417](https://github.com/Kangentic/kangentic/pull/1417))
- The notice about a new update has a Restart to update button, so you no longer have to open the Updates page first ([#1417](https://github.com/Kangentic/kangentic/pull/1417))
- The design guide learns from more of your notes. When a note is about how a canvas is presented, such as its order, its size or how much detail it holds, the Design agent saves it as a rule for later designs. A rule your note disagrees with is rewritten ([#1420](https://github.com/Kangentic/kangentic/pull/1420))
- When an agent saves or starts a workflow and no Automation agent can judge its steps, the reply says so and names the setting. Before, cards waited to be dragged and nothing said why ([#1415](https://github.com/Kangentic/kangentic/pull/1415))

## Fixes
- Opening Kangentic while an update was still installing after a quit could leave no app open. The new version now opens when the install is done ([#1417](https://github.com/Kangentic/kangentic/pull/1417))
- Turning Automatic updates on after an update had already downloaded left that update stuck: a quit installed nothing on Windows, and Restart to update did nothing on macOS ([#1417](https://github.com/Kangentic/kangentic/pull/1417))
- With a dialog, Settings or the search palette open, a click on a notification's X closed the dialog instead. The X and Copy now work there, and a click on a notification no longer closes the dialog, image preview or task window under it ([#1416](https://github.com/Kangentic/kangentic/pull/1416))
- On a busy computer a card could go idle while Claude Code's background command was still running ([#1419](https://github.com/Kangentic/kangentic/pull/1419))
- A background command that an agent marked as a service could still hold up a workflow step ([#1419](https://github.com/Kangentic/kangentic/pull/1419))
- When a workflow starts, the reply no longer says that a task already in Done waits for you ([#1415](https://github.com/Kangentic/kangentic/pull/1415))

## Other
- The web demo's contoso-web project has a second board, Bugfixes, with its own columns ([#1421](https://github.com/Kangentic/kangentic/pull/1421))
- The web demo and its pictures can be updated between app releases ([#1418](https://github.com/Kangentic/kangentic/pull/1418))
- Usage events say what started an update's install and, on Linux, whether the running version came from the package or the home folder. They also count workflows that start ([#1417](https://github.com/Kangentic/kangentic/pull/1417), [#1422](https://github.com/Kangentic/kangentic/pull/1422), [#1415](https://github.com/Kangentic/kangentic/pull/1415))
- The user guide shows how to put tasks already on your board in a workflow ([#1415](https://github.com/Kangentic/kangentic/pull/1415))
- The docs cover the new update steps on each platform, and more of them is covered by tests ([#1422](https://github.com/Kangentic/kangentic/pull/1422), [#1417](https://github.com/Kangentic/kangentic/pull/1417))
- Release steps were updated from the 0.76.0 run ([d07a109](https://github.com/Kangentic/kangentic/commit/d07a1092c78335688878ade355fead1ce74c725e), [3a566ab](https://github.com/Kangentic/kangentic/commit/3a566ab455c454b33fc5ecadbb5b7d73ad6592f9), [04d7f80](https://github.com/Kangentic/kangentic/commit/04d7f80d1876bbbf1ec0d669d12cd11de9a06cbc))
