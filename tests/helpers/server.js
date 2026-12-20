import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../../server/config.js';
import { start } from '../../server/index.js';

const resources = new WeakMap();

/** @param {import('node:test').TestContext} t */
export async function temporaryData(t) {
  const dir = await mkdtemp(join(tmpdir(), 'watchtogether-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {import('node:test').TestContext} t */
export async function testServer(t, env = {}) {
  if (!resources.has(t)) {
    const resource = { servers: [], directories: [] };
    resources.set(t, resource);
    t.after(async () => {
      try {
        await Promise.all(resource.servers.map(server => server.shutdown()));
      } finally {
        await Promise.all(resource.directories.map(dir => rm(dir, { recursive: true, force: true })));
      }
    });
  }
  const resource = resources.get(t);
  const config = readConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: env.DATA_DIR ?? await mkdtemp(join(tmpdir(), '.watchtogether-')),
    FFMPEG_PATH: process.env.FFMPEG_PATH,
    FFPROBE_PATH: process.env.FFPROBE_PATH,
    ...env,
  });
  if (!env.DATA_DIR) resource.directories.push(config.dataDir);
  const server = await start(config);
  resource.servers.push(server);
  const close = () => server.shutdown();
  return { config, server, close, url: `http://127.0.0.1:${server.address().port}` };
}
