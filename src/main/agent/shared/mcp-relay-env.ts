/**
 * The variables that tell a session's MCP relay which of Kangentic's servers is
 * its own: `mcp-relay-bridge.js`, and the WSL hook transport's `mcp` mode. They
 * live in the session's environment, so the entry a CLI starts the relay with
 * is the same for every session, and the token is never in argv or on disk.
 *
 * Cursor, Gemini and Grok name the same two in their own config's references,
 * and Codex names the token, as Droid does on a computer with no node.
 */
export const KANGENTIC_MCP_URL_ENV = 'KANGENTIC_MCP_URL';
export const KANGENTIC_MCP_TOKEN_ENV = 'KANGENTIC_MCP_TOKEN';
