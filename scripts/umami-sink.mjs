#!/usr/bin/env node
/**
 * Local Umami sink: see every analytics event the app sends, end to end,
 * without touching our production Umami server.
 *
 * Run this, then start Kangentic with
 *
 *   KANGENTIC_TELEMETRY=1
 *   KANGENTIC_UMAMI_URL=http://localhost:3000
 *   KANGENTIC_ERROR_REPORTING=0
 *
 * (the last one because error reporting inherits the telemetry switch, and a
 * dev build should not start sending real errors to Sentry just to watch
 * analytics) and each POST to /api/send prints here as
 * `[umami] <event name, or pageview> <url> id=<first 8 of the install id> (<id length> chars) <data>`.
 * This is the acceptance test for anything in the quit path (nothing sent
 * from there can land, which is why app_launch reports the previous run) and
 * for the once-per-run events. See docs/telemetry/usage-analytics.md, "Local verification".
 */
import http from 'node:http';

const PORT = 3000;

function describeUmamiBody(body) {
  const payload = body && typeof body === 'object' && body.payload ? body.payload : {};
  const name = payload.name ?? 'pageview';
  const id = typeof payload.id === 'string' ? `${payload.id.slice(0, 8)} (${payload.id.length} chars)` : '(no id)';
  const data = payload.data ? ` ${JSON.stringify(payload.data)}` : '';
  return `[umami] ${name} ${payload.url ?? '(no url)'} id=${id}${data}`;
}

const server = http.createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => {
    body += chunk;
  });
  request.on('end', () => {
    const stamp = new Date().toISOString();
    try {
      if (request.url !== '/api/send') throw new Error('not an Umami send');
      console.log(`${stamp} ${describeUmamiBody(JSON.parse(body))}`);
    } catch {
      console.log(`${stamp} ${request.method} ${request.url} (unparsed) ${body}`);
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
});

// Loopback only. The app reaches this from the same machine, so binding the
// default (every interface) would put a sink that accepts and prints arbitrary
// posted JSON on the local network for no gain.
server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`umami-sink: port ${PORT} is already in use. Stop whatever holds it, then run this again.`);
    process.exit(1);
  }
  throw error;
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`umami-sink listening on http://localhost:${PORT}/api/send`);
  console.log(
    `Set these in Kangentic's environment: KANGENTIC_TELEMETRY=1, KANGENTIC_UMAMI_URL=http://localhost:${PORT}, KANGENTIC_ERROR_REPORTING=0`,
  );
});
