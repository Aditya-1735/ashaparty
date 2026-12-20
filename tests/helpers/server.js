import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../../server/config.js';
import { start } from '../../server/index.js';

/** @param {import('node:test').TestContext} t */
export async function temporaryData(t) {
  const dir = await mkdtemp(join(tmpdir(), 'watchtogether-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {import('node:test').TestContext} t */
export async function testServer(t, env = {}) {
  const config = readConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: await temporaryData(t),
    ...env,
  });
  const server = await start(config);
  const close = () => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
  t.after(() => server.listening && close());
  return { config, server, close, url: `http://127.0.0.1:${server.address().port}` };
}
