/**
 * The MCP relay an agent CLI starts (`src/main/agent/mcp-relay-bridge.js`),
 * run as the CLI runs it: the real script under node, lines on its stdin, and
 * a real loopback server standing in for Kangentic's.
 *
 * What a user loses if it breaks: the agent's `kangentic_*` tools, or the
 * session's token on the way to somewhere that is not Kangentic.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';

const RELAY = path.resolve(__dirname, '../../src/main/agent/mcp-relay-bridge.js');
const TOKEN = 'relay-test-token-5c1e';

interface Received { url: string; token: string | undefined; body: string }
interface Answer { jsonrpc: string; id: number | string; result?: Record<string, unknown>; error?: { code: number; message: string } }

const servers: Server[] = [];
const relays: ChildProcessWithoutNullStreams[] = [];

afterEach(() => {
  for (const relay of relays.splice(0)) relay.kill();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** A loopback server that answers each POST through `answer`, or echoes the call's id. */
async function startServer(
  answer: (received: Received, response: ServerResponse) => void = (received, response) => {
    response.end(JSON.stringify({ jsonrpc: '2.0', id: (JSON.parse(received.body) as { id: number }).id, result: { url: received.url } }));
  },
): Promise<{ origin: string; received: Received[]; server: Server }> {
  const received: Received[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const entry = { url: request.url ?? '', token: request.headers['x-kangentic-token'] as string | undefined, body };
      received.push(entry);
      answer(entry, response);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('the server has no port');
  return { origin: `http://127.0.0.1:${address.port}`, received, server };
}

/** Start a relay. `url` is its whole configuration: the script takes no argument. */
function startRelay(url: string | null): {
  send: (message: object) => void;
  sendText: (text: string) => void;
  answers: (count: number) => Promise<Answer[]>;
  closeStdin: () => void;
  exited: Promise<number | null>;
  output: () => string;
} {
  const env: NodeJS.ProcessEnv = { ...process.env, KANGENTIC_MCP_TOKEN: TOKEN };
  delete env.KANGENTIC_MCP_URL;
  if (url !== null) env.KANGENTIC_MCP_URL = url;
  const child = spawn(process.execPath, [RELAY], { env, windowsHide: true });
  relays.push(child);
  let output = '';
  const waiters = new Set<() => void>();
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
    for (const waiter of waiters) waiter();
  });
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  const lines = (): string[] => output.split('\n').slice(0, -1);
  return {
    send: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
    sendText: (text) => child.stdin.write(text),
    answers: (count) => new Promise<Answer[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`waited for ${count} answers, got: ${output}`)), 10_000);
      const check = (): void => {
        if (lines().length < count) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(lines().map((line) => JSON.parse(line) as Answer));
      };
      waiters.add(check);
      check();
    }),
    closeStdin: () => child.stdin.end(),
    exited,
    output: () => output,
  };
}

const call = (id: number | string, method = 'tools/list') => ({ jsonrpc: '2.0', id, method });

describe('the MCP relay', { timeout: 20_000 }, () => {
  it('posts each line as it came with the token in a header, and prints the answer', async () => {
    const { origin, received } = await startServer();
    const relay = startRelay(`${origin}/mcp/project/session`);
    const line = '{"method":"tools/call","params":{"text":"cost $HOME \\\\ café \\"quoted\\""},"jsonrpc":"2.0","id":1}';

    relay.sendText(`${line}\n`);

    expect(await relay.answers(1)).toEqual([{ jsonrpc: '2.0', id: 1, result: { url: '/mcp/project/session' } }]);
    expect(received).toEqual([{ url: '/mcp/project/session', token: TOKEN, body: line }]);
  });

  it('keeps two sessions in one folder apart: each relay reaches its own URL', async () => {
    const { origin } = await startServer();
    const first = startRelay(`${origin}/mcp/project/first`);
    const second = startRelay(`${origin}/mcp/project/second`);

    first.send(call(1));
    second.send(call(1));

    expect((await first.answers(1))[0].result).toEqual({ url: '/mcp/project/first' });
    expect((await second.answers(1))[0].result).toEqual({ url: '/mcp/project/second' });
  });

  it('prints nothing for a notification, and reads a line that arrives in pieces', async () => {
    const { origin, received } = await startServer((entry, response) => {
      const { id } = JSON.parse(entry.body) as { id?: number };
      if (id === undefined) response.writeHead(202).end();
      else response.end(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
    });
    const relay = startRelay(`${origin}/mcp/project`);

    relay.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const [head, tail] = ['{"jsonrpc":"2.0","id":', '2,"method":"ping"}\r\n'];
    relay.sendText(head);
    await expect.poll(() => received.length).toBe(1);
    relay.sendText(tail);

    expect(await relay.answers(1)).toEqual([{ jsonrpc: '2.0', id: 2, result: {} }]);
  });

  it('answers a fast call while a slow one is still running', async () => {
    let finishSlow: () => void = () => undefined;
    const { origin } = await startServer((entry, response) => {
      const { id } = JSON.parse(entry.body) as { id: number };
      const finish = (): void => { response.end(JSON.stringify({ jsonrpc: '2.0', id, result: {} })); };
      if (id === 1) finishSlow = finish;
      else finish();
    });
    const relay = startRelay(`${origin}/mcp/project`);

    relay.send(call(1, 'tools/call'));
    relay.send(call(2));

    expect((await relay.answers(1)).map((answer) => answer.id)).toEqual([2]);
    finishSlow();
    expect((await relay.answers(2)).map((answer) => answer.id)).toEqual([2, 1]);
  });

  it('answers a call that fails with an error for its id, naming no URL or token, and goes on', async () => {
    const statuses = [401, 404, 500];
    const { origin, server } = await startServer((entry, response) => {
      const status = statuses.shift();
      if (status !== undefined) response.writeHead(status).end(`refused ${TOKEN}`);
      else response.end(JSON.stringify({ jsonrpc: '2.0', id: (JSON.parse(entry.body) as { id: number }).id, result: {} }));
    });
    const relay = startRelay(`${origin}/mcp/project`);

    for (const id of [1, 2, 3]) {
      relay.send(call(id));
      const answers = await relay.answers(id);
      expect(answers[id - 1]).toMatchObject({ id, error: { code: -32603 } });
    }
    // The relay is still running, and the next call works.
    relay.send(call(4));
    expect((await relay.answers(4))[3]).toEqual({ jsonrpc: '2.0', id: 4, result: {} });

    // A server that is gone (Kangentic restarting) is an error too, not an exit.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    relay.send(call('five'));
    expect((await relay.answers(5))[4]).toMatchObject({ id: 'five', error: { code: -32603 } });

    expect(relay.output()).not.toContain(TOKEN);
    expect(relay.output()).not.toContain(origin);
    expect(relay.output()).not.toContain('/mcp/');
  });

  it('sends the token nowhere but Kangentic\'s own server', async () => {
    const { origin, received } = await startServer();
    const port = new URL(origin).port;
    for (const url of [`${origin}/other`, `http://localhost:${port}/mcp/project`, `https://127.0.0.1:${port}/mcp/project`, `http://127.0.0.1.example.com:${port}/mcp/project`, 'not a url']) {
      const relay = startRelay(url);
      relay.send(call(1));
      expect((await relay.answers(1))[0], url).toMatchObject({ id: 1, error: { code: -32603 } });
    }
    expect(received).toEqual([]);
  });

  it('with no URL connects and lists no tools, so a hand-started CLI shows no error', async () => {
    const relay = startRelay(null);

    // Goose tries a newer handshake first and falls back on the -32601.
    relay.send(call(0, 'server/discover'));
    relay.send({ ...call(1, 'initialize'), params: { protocolVersion: '2025-11-25' } });
    relay.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    relay.send(call('two', 'tools/list'));
    relay.send(call(3, 'ping'));

    const answers = await relay.answers(4);
    expect(answers[0]).toMatchObject({ id: 0, error: { code: -32601 } });
    expect(answers[1]).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'kangentic', version: '0.0.0' } },
    });
    expect(answers[2]).toEqual({ jsonrpc: '2.0', id: 'two', result: { tools: [] } });
    expect(answers[3]).toEqual({ jsonrpc: '2.0', id: 3, result: {} });
  });

  it('with no URL answers an initialize that names no protocol version with a dated one', async () => {
    const relay = startRelay(null);

    relay.send(call(1, 'initialize'));
    relay.send({ ...call(2, 'initialize'), params: { protocolVersion: 20251125 } });

    const answers = await relay.answers(2);
    for (const answer of answers) {
      expect(answer.result?.protocolVersion, `id ${answer.id}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('answers a call the server took with an empty body with an error, and prints nothing for a notification', async () => {
    const { origin, received } = await startServer((entry, response) => {
      const { id, method } = JSON.parse(entry.body) as { id?: number; method: string };
      if (id === 1) response.end();
      else if (method === 'notifications/accepted') response.writeHead(202).end();
      else if (method === 'notifications/empty') response.end();
      else response.end(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
    });
    const relay = startRelay(`${origin}/mcp/project`);

    relay.send(call(1, 'tools/call'));
    expect((await relay.answers(1))[0]).toMatchObject({ id: 1, error: { code: -32603 } });

    relay.send({ jsonrpc: '2.0', method: 'notifications/accepted' });
    relay.send({ jsonrpc: '2.0', method: 'notifications/empty' });
    await expect.poll(() => received.length).toBe(3);
    // The relay went on: a later call is answered, and the notifications added no line.
    relay.send(call(2));
    const answers = await relay.answers(2);
    expect(answers.map((answer) => answer.id)).toEqual([1, 2]);
    expect(relay.output().split('\n')).toHaveLength(3);
  });

  it('prints a pretty-printed response as one line', async () => {
    const { origin } = await startServer((entry, response) => {
      const { id } = JSON.parse(entry.body) as { id: number };
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [{ name: 'a' }] } }, null, 2));
    });
    const relay = startRelay(`${origin}/mcp/project`);

    relay.send(call(1));

    expect(await relay.answers(1)).toEqual([{ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'a' }] } }]);
    expect(relay.output().trimEnd()).not.toContain('\n');
  });

  it('answers a batch to a failing server with one error per call and none for its notifications', async () => {
    const { origin } = await startServer((_entry, response) => { response.writeHead(500).end(); });
    const relay = startRelay(`${origin}/mcp/project`);

    relay.sendText(`${JSON.stringify([call(1), { jsonrpc: '2.0', method: 'notifications/x' }, call('b')])}\n`);

    const [line] = await relay.answers(1);
    expect(line).toEqual([
      { jsonrpc: '2.0', id: 1, error: { code: -32603, message: expect.stringContaining('HTTP 500') } },
      { jsonrpc: '2.0', id: 'b', error: { code: -32603, message: expect.stringContaining('HTTP 500') } },
    ]);
  });

  it('answers a response that breaks off mid-body with an error saying it did not arrive whole', async () => {
    const { origin } = await startServer((_entry, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' });
      response.write('{"jsonrpc":"2.0","id":1,', () => response.socket?.destroy());
    });
    const relay = startRelay(`${origin}/mcp/project`);

    relay.send(call(1, 'tools/call'));

    const [answer] = await relay.answers(1);
    expect(answer).toMatchObject({ id: 1, error: { code: -32603 } });
    expect(answer.error?.message).toContain('did not arrive whole');
  });

  it('exits when its CLI closes stdin, with a call still running', async () => {
    const { origin, received } = await startServer(() => undefined);
    const relay = startRelay(`${origin}/mcp/project`);
    relay.send(call(1, 'tools/call'));
    await expect.poll(() => received.length).toBe(1);

    relay.closeStdin();

    expect(await relay.exited).toBe(0);
  });
});
