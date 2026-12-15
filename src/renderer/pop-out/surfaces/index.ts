import { registerSurface } from '../surface-registry';
import { statsSurface } from './stats-surface';
import { changesSurface } from './changes-surface';
import { changesFileSurface } from './changes-file-surface';
import { browserSurface } from './browser-surface';
import { monitorSurface } from './monitor-surface';
import { knowledgeGraphSurface } from './knowledge-graph-surface';
import { commandTerminalSurface } from './command-terminal-surface';
import { workflowsSurface } from './workflows-surface';
import { shellSurface } from './shell-surface';
import { taskDetailSurface } from './task-detail-surface';

// Side-effect registration: importing this module (once, from PopOutSurfaceRoot)
// populates the surface registry before any pop-out window's getSurface() call.
registerSurface(statsSurface);
registerSurface(changesSurface);
registerSurface(changesFileSurface);
registerSurface(browserSurface);
registerSurface(monitorSurface);
registerSurface(knowledgeGraphSurface);
registerSurface(commandTerminalSurface);
registerSurface(workflowsSurface);
registerSurface(shellSurface);
registerSurface(taskDetailSurface);
