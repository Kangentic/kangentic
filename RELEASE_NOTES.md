## Features
- Agents can rename a workflow over MCP, whether it has started or not ([#1302](https://github.com/Kangentic/kangentic/pull/1302))
- A task's Design agent spend now counts in the task's cost: the summary strip, the completed task view's Agents card (Main, Isolated, Design), and a Design agents card on the Usage page ([#1303](https://github.com/Kangentic/kangentic/pull/1303))
- The Design agent draws as many options as a decision really has: one when the answer is clear, two or three when there are real alternatives, up to five ([#1298](https://github.com/Kangentic/kangentic/pull/1298))
- The web demo has a new scene that steps the Artifacts view's Timeline through a canvas's versions ([#1300](https://github.com/Kangentic/kangentic/pull/1300))

## Fixes
- The Artifacts view keeps a canvas where you left it when a new version arrives, instead of throwing it back to the top ([#1299](https://github.com/Kangentic/kangentic/pull/1299))
- The Artifacts view no longer says the agent's turn ended without saving a version while the agent is still working on your notes ([#1301](https://github.com/Kangentic/kangentic/pull/1301))
- A note typed on a new mark keeps its text and no longer takes the keyboard from the message box when a version saves ([#1301](https://github.com/Kangentic/kangentic/pull/1301))
- An artifact page that loaded again no longer shows a failure for answers meant for the page it replaced ([#1302](https://github.com/Kangentic/kangentic/pull/1302))

## Other
- The web demo's recorded artifact sends are steadier, with tests that pin each recording ([#1300](https://github.com/Kangentic/kangentic/pull/1300))
- Docs and tests for the changes above, and release process notes from the v0.73.0 run ([a707c3a](https://github.com/Kangentic/kangentic/commit/a707c3a3a22bc5bcbad8e1c90a5bb0dd4b200bb1))
