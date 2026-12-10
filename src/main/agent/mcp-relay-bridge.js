#!/usr/bin/env node
/**
 * MCP Relay Bridge - a stdio MCP server that forwards to Kangentic's own HTTP
 * one, for an agent CLI that cannot be given a per-session URL and token (no
 * headers on its HTTP servers, or a config file every session shares).
 *
 * The CLI starts it with no argument, and it reads the session's server from
 * the environment the CLI passes on:
 *
 *   KANGENTIC_MCP_URL    http://127.0.0.1:<port>/mcp/<projectId>[/<sessionId>]
 *   KANGENTIC_MCP_TOKEN  the server's token, sent as X-Kangentic-Token
 *
 * So the config entry is the same bytes for every session, the token is never
 * in argv or on disk, and two sessions in one folder each reach their own URL.
 * `src/main/agent/shared/kangentic-mcp-server.ts` builds that entry and that
 * environment. A CLI in a WSL distro or on an SSH host runs the WSL hook
 * transport's `sh` script instead, which does the same job.
 *
 * Each line on stdin is one JSON-RPC message. It is posted as it came, and the
 * answer goes out on one line. Calls run side by side, so a slow one holds up
 * no other. A call that fails is answered with a JSON-RPC error and the relay
 * keeps running, since a CLI may never restart a server that stopped (Kimi).
 * There is no timeout here: the CLI has its own. It exits when stdin closes.
 *
 * With no URL (a CLI the user started by hand, or a session with Kangentic's
 * MCP server turned off) it connects and lists no tools, so nobody sees an
 * error for a server that was never meant to be there.
 *
 * Plain Node, run by whatever `node` the user has: built-ins only.
 */

const http = require('http');

/** JSON-RPC's "internal error", which the spec gives a transport failure, and its "method not found". */
const INTERNAL_ERROR = -32603;
const METHOD_NOT_FOUND = -32601;

/** The version answered to an `initialize` that names none. */
const FALLBACK_PROTOCOL_VERSION = '2025-06-18';

/** The parsed message, or null for a line that is not JSON. */
function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** The calls in a message that want an answer: a method with an id, alone or in a batch. */
function callsIn(message) {
  const entries = Array.isArray(message) ? message : [message];
  return entries.filter((entry) => entry && typeof entry === 'object' && typeof entry.method === 'string'
    && (typeof entry.id === 'string' || typeof entry.id === 'number'));
}

/** One answer per call, in the shape the message came in, or null when nothing in it wants one. */
function answerEach(message, answerOf) {
  const answers = callsIn(message).map((call) => ({ jsonrpc: '2.0', id: call.id, ...answerOf(call) }));
  if (answers.length === 0) return null;
  return JSON.stringify(Array.isArray(message) ? answers : answers[0]);
}

function errorAnswer(message, text) {
  return answerEach(message, () => ({ error: { code: INTERNAL_ERROR, message: text } }));
}

/** What a server with no tools answers, for a relay that was given no URL. */
function emptyServerAnswer(message) {
  return answerEach(message, (call) => {
    if (call.method === 'initialize') {
      const requested = call.params && call.params.protocolVersion;
      return {
        result: {
          protocolVersion: typeof requested === 'string' ? requested : FALLBACK_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'kangentic', version: '0.0.0' },
        },
      };
    }
    if (call.method === 'ping') return { result: {} };
    if (call.method === 'tools/list') return { result: { tools: [] } };
    // A client may try a newer handshake first, and falls back on this answer.
    return { error: { code: METHOD_NOT_FOUND, message: 'Method not found' } };
  });
}

/** Kangentic's own server and nothing else: a token never goes to another address. */
function isKangenticServer(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && parsed.pathname.startsWith('/mcp/');
  } catch {
    return false;
  }
}

/** What an HTTP status means for the agent. It names no URL, token or response body. */
function describeStatus(status) {
  if (status === 401) return "HTTP 401. Kangentic refused this session's token. Restart this session so it starts with the current one.";
  if (status === 404) return "HTTP 404. Kangentic's MCP server is turned off, or this project is not open in it. Turn it on under Settings, MCP Server, then call the tool again.";
  if (status >= 500) return `HTTP ${status}. Kangentic's MCP server failed on this call. Retry once. If it repeats, tell the user.`;
  return `HTTP ${status} from Kangentic's MCP server.`;
}

/** A response body as one line, or null when it holds no JSON-RPC message (a notification's 202). */
function answerLine(body) {
  const text = body.trim();
  if (text.length === 0) return null;
  const parsed = parseLine(text);
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  if (!entries.every((entry) => entry && typeof entry === 'object' && entry.jsonrpc === '2.0')) return null;
  return /[\r\n]/.test(text) ? JSON.stringify(parsed) : text;
}

/** What a call gets when Kangentic took it and its answer cannot be read. */
const UNREADABLE_ANSWER = "Kangentic's answer did not arrive whole. The call may have run there, so check what it changed before calling it again.";

/** Post one message and resolve with the line to print, or null for nothing. Never rejects. */
function postMessage(line, url, token) {
  return new Promise((resolve) => {
    const unreachable = (error) => resolve(errorAnswer(
      parseLine(line),
      `Kangentic's MCP server could not be reached (${(error && error.code) || 'no connection'}). Retry in a moment. If it keeps failing, the Kangentic app may be restarting.`,
    ));
    const body = Buffer.from(line, 'utf8');
    const request = http.request(url, {
      method: 'POST',
      // A connection per call: a kept-alive one can be closed by the server
      // just as a call goes out on it, and that call cannot safely run twice.
      agent: false,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'X-Kangentic-Token': token,
        'Content-Length': body.length,
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', () => resolve(errorAnswer(parseLine(line), UNREADABLE_ANSWER)));
      response.on('end', () => {
        const answer = answerLine(Buffer.concat(chunks).toString('utf8'));
        if (answer !== null) return resolve(answer);
        // A notification's 202 has no answer, and `errorAnswer` gives it none.
        const status = response.statusCode || 0;
        const taken = status >= 200 && status < 300;
        return resolve(errorAnswer(parseLine(line), taken ? UNREADABLE_ANSWER : describeStatus(status)));
      });
    });
    request.on('error', unreachable);
    request.end(body);
  });
}

/** The line to print for one line of stdin, or null for nothing. Never rejects. */
async function relayLine(line, environment) {
  const url = (environment.KANGENTIC_MCP_URL || '').trim();
  if (url === '') return emptyServerAnswer(parseLine(line));
  if (!isKangenticServer(url)) return errorAnswer(parseLine(line), "KANGENTIC_MCP_URL does not name Kangentic's MCP server.");
  return postMessage(line, url, environment.KANGENTIC_MCP_TOKEN || '');
}

function handle(line) {
  if (line.trim().length === 0) return;
  relayLine(line, process.env).then((answer) => {
    if (answer !== null) process.stdout.write(`${answer}\n`);
  }, () => {
    // relayLine never rejects. Were it to, this call goes unanswered and the relay runs on.
  });
}

let pending = '';

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  const lines = pending.split('\n');
  pending = lines.pop();
  for (const line of lines) handle(line.replace(/\r$/, ''));
});
// Nobody is left to read an answer, so a call still running is not waited for.
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));
process.stdout.on('error', () => process.exit(0));
