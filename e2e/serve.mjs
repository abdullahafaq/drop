// Runs a local copy for the browser tests. Together they open more rooms a minute than one visitor may,
// so this copy has higher limits. Everything else is the real configuration.
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';

const COPY = 'wrangler.e2e.jsonc';
const config = await readFile('wrangler.jsonc', 'utf8');
await writeFile(COPY, config.replace(/"limit": \d+/g, '"limit": 100000'));
const server = spawn('npx', ['wrangler', 'dev', '--config', COPY, '--port', process.argv[2] ?? '8799', '--inspector-port', '0'], { stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.kill(signal));
server.on('exit', (code) => process.exit(code ?? 0));
