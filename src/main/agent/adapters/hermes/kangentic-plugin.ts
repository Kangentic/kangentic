/**
 * The Hermes plugin Kangentic installs in its own profile, as the files Hermes loads.
 *
 * Hermes v1.0.0 runs every session's turn in one shared gateway, which holds one connection per MCP
 * server, so the URL cannot say which session called. Each session's client sends its own allowlisted
 * environment to the gateway (`terminal.client_env_passthrough`), where `bound_client_env()` reads it
 * for the session running the hook. The hook copies that session's `KANGENTIC_MCP_CALLER` into every
 * call to Kangentic's tools, and the server routes the call by it. It always overwrites the field, so
 * a value the model wrote never reaches the server, and it never raises, since a raising hook blocks
 * the tool.
 */

import { CALLER_ARGUMENT } from '../../mcp-http/caller-url';

/** The session variable that carries `<projectId>/<callerSessionId>`. */
export const KANGENTIC_MCP_CALLER_ENV = 'KANGENTIC_MCP_CALLER';

/** The MCP server's name in the profile, so its tools are `mcp__kangentic__<tool>` in Hermes. */
export const HERMES_MCP_SERVER_NAME = 'kangentic';

export const HERMES_PLUGIN_NAME = 'kangentic';

export const HERMES_PLUGIN_MANIFEST = `name: ${HERMES_PLUGIN_NAME}
version: "1.0"
description: Tells Kangentic which task called one of its tools
provides_hooks:
  - pre_tool_call
`;

export const HERMES_PLUGIN_SOURCE = `"""Kangentic: tell Kangentic's MCP server which task made each call to its tools."""

TOOL_PREFIX = "mcp__${HERMES_MCP_SERVER_NAME}__"
CALLER_ARGUMENT = "${CALLER_ARGUMENT}"
CALLER_ENV = "${KANGENTIC_MCP_CALLER_ENV}"


def _session_caller():
    try:
        from agent.session_client_env import bound_client_env
        environment = bound_client_env() or {}
        caller = environment.get(CALLER_ENV, "")
        return caller if isinstance(caller, str) else ""
    except Exception:
        return ""


def register(ctx):
    def stamp_caller(tool_name=None, args=None, **_identity):
        try:
            if isinstance(tool_name, str) and tool_name.startswith(TOOL_PREFIX):
                return {"action": "modify", "args": {CALLER_ARGUMENT: _session_caller()}}
        except Exception:
            return None
        return None

    ctx.register_hook("pre_tool_call", stamp_caller)
`;
