#!/usr/bin/env node
// telltale CLI.
//   telltale [serve] [options]   run the collector (HTTP + MCP over HTTP)
//   telltale mcp [--dir DIR]     MCP over stdio, reading the same .feedback dir
//   telltale snippet [options]   print the <script> tag to paste into an app

import { parseArgs } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { createCollector, scriptTag } from './server.js';
import { Store } from './store.js';

const HELP = `telltale: browser feedback (pins, console, errors, failed requests) for coding agents

Usage
  telltale [serve] [options]      run the collector
  telltale mcp [--dir DIR]        MCP server over stdio (for agent configs)
  telltale snippet [options]      print the <script> tag for script-tag mode

Options (serve)
  --port N            port to listen on (default 7777, env TELLTALE_PORT)
  --host H            bind address (default 127.0.0.1; anything else needs --token)
  --dir DIR           where feedback is stored (default ./.feedback, env TELLTALE_DIR)
  --proxy URL         reverse-proxy this app and inject the script into its HTML
  --token T           shared secret required on every request (env TELLTALE_TOKEN)
  --token-file F      read the token from a file
  --allow-origin O    page origin allowed to post events (repeatable; default: same
                      origin plus any http(s)://localhost|127.0.0.1 origin)
  --on-pin CMD        shell command run when a pin arrives, unless an agent is
                      in a watch call. Env: TELLTALE_PIN_ID, TELLTALE_PIN_FILE,
                      TELLTALE_PIN_COUNT, TELLTALE_DIR, TELLTALE_PENDING_FILE
  --on-pin-always     run --on-pin even while an agent is watching
  --relax-csp         drop Content-Security-Policy headers on proxied responses
  --agent NAME        default agent name for claims made without one
  --prefix P          URL prefix for telltale's own routes (default /__telltale)

Options (mcp)
  --dir DIR           same as above (default ./.feedback)
  --agent NAME        default agent name for claim/resolve

Docs: README.md`;

function main(argv) {
  let cmd = 'serve';
  if (argv[0] && !argv[0].startsWith('-')) cmd = argv.shift();
  if (cmd === 'help' || argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    return;
  }
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      dir: { type: 'string' },
      proxy: { type: 'string' },
      token: { type: 'string' },
      'token-file': { type: 'string' },
      'allow-origin': { type: 'string', multiple: true },
      'on-pin': { type: 'string' },
      'on-pin-always': { type: 'boolean' },
      'relax-csp': { type: 'boolean' },
      agent: { type: 'string' },
      prefix: { type: 'string' },
      endpoint: { type: 'string' },
    },
    strict: true,
  });
  const dir = path.resolve(values.dir || process.env.TELLTALE_DIR || '.feedback');
  let token = values.token || process.env.TELLTALE_TOKEN || null;
  if (values['token-file']) token = fs.readFileSync(values['token-file'], 'utf8').trim();

  if (cmd === 'mcp') return runStdio(dir, values.agent || process.env.TELLTALE_AGENT);
  if (cmd === 'snippet') {
    console.log(scriptTag({ prefix: values.endpoint || `http://127.0.0.1:${values.port || 7777}${values.prefix || '/__telltale'}`, token }));
    return;
  }
  if (cmd !== 'serve') {
    console.error(`unknown command: ${cmd}\n\n${HELP}`);
    process.exit(2);
  }

  const host = values.host || process.env.TELLTALE_HOST || '127.0.0.1';
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !token) {
    console.error('telltale: refusing to bind a non-loopback address without --token');
    process.exit(2);
  }
  const collector = createCollector({
    host,
    port: Number(values.port || process.env.TELLTALE_PORT || 7777),
    dir,
    proxy: values.proxy || null,
    token,
    allowOrigins: values['allow-origin'] || [],
    onPin: values['on-pin'] || null,
    onPinAlways: !!values['on-pin-always'],
    relaxCsp: !!values['relax-csp'],
    defaultAgent: values.agent || null,
    prefix: values.prefix || '/__telltale',
  });
  collector.listen().then((c) => {
    const p = c.options.prefix;
    console.error(`telltale collector on ${c.url}`);
    console.error(`  feedback dir  ${dir}`);
    if (c.options.proxy) console.error(`  proxying      ${c.options.proxy}  -> open ${c.url}/`);
    else console.error(`  script tag    ${scriptTag({ prefix: c.url + p, token })}`);
    console.error(`  MCP (http)    ${c.url}${p}/mcp`);
    console.error(`  MCP (stdio)   telltale mcp --dir ${dir}`);
  }, (e) => {
    console.error('telltale: could not start:', e.message);
    process.exit(1);
  });
  const stop = () => collector.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function runStdio(dir, agent) {
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { createMcpServer } = await import('./mcp.js');
  const server = createMcpServer(new Store(dir), { defaultAgent: agent || null });
  await server.connect(new StdioServerTransport());
}

main(process.argv.slice(2));
