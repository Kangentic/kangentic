/**
 * Where a session's captures live and how its agent names one. A Browser pane
 * Send writes its screenshot here, and a Changes panel comment its long picked
 * diff. Both @-mention the file in the paste, so both need the path as the
 * agent sees it from where it works.
 */

import path from 'node:path';
import { isCrossDrivePath, isValidSessionId } from '../handlers/browser-payload';

/**
 * The session's capture folder. It sits under the project root, beside the
 * session folder that resource cleanup already removes. The session id becomes
 * part of the path, so anything that is not a UUID is refused before it can
 * walk out of the sessions folder.
 */
export function sessionCaptureDir(projectRoot: string, sessionId: string): string {
  if (!isValidSessionId(sessionId)) throw new Error('A session capture folder needs a well-formed session id');
  return path.join(projectRoot, '.kangentic', 'sessions', sessionId, 'captures');
}

/**
 * A file's path as the agent working in `agentCwd` mentions it: relative to its
 * folder, which starts with `..` for a worktree agent. On Windows a file on
 * another drive or share has no relative path, so it keeps its absolute one.
 */
export function pathForAgent(agentCwd: string, absolutePath: string): string {
  const relative = path.relative(agentCwd, absolutePath);
  return isCrossDrivePath(relative) ? absolutePath : relative;
}
