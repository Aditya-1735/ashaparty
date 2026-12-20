import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createAuth } from './auth.js';
import { readConfig } from './config.js';
import { createApp } from './http.js';
import { createMedia } from './media.js';
import { attachRealtime } from './realtime.js';
import { openStore } from './store.js';
import { createUploads } from './upload.js';

const exec = promisify(execFile);

async function checkStartup(config) {
  await Promise.all([['FFMPEG_PATH', config.ffmpeg], ['FFPROBE_PATH', config.ffprobe]].map(
    async ([key, binary]) => {
      try {
        await exec(binary, ['-version'], { timeout: 10_000, windowsHide: true });
      } catch {
        throw new Error(`${key} cannot run ${binary} -version`);
      }
    },
  ));

  try {
    await mkdir(config.dataDir, { recursive: true });
    await rmdir(await mkdtemp(join(config.dataDir, '.write-test-')));
  } catch {
    throw new Error('DATA_DIR is not writable');
  }
}

/** @param {ReturnType<typeof readConfig>} config */
export async function start(config = readConfig()) {
  await checkStartup(config);
  const [store, auth] = await Promise.all([openStore(config.dataDir), createAuth(config)]);
  const uploads = createUploads(config, store);
  const media = createMedia(config, store, uploads);
  await media.expireRooms();
  await uploads.cleanup();
  const app = createApp(config, store, auth, uploads, media);
  const server = createServer(app);
  const closeRealtime = attachRealtime(server, config, store, auth, media);
  server.listen(config.port, config.host);
  await once(server, 'listening');
  media.restore();
  let maintenance;
  const cleanup = setInterval(() => {
    maintenance ??= (async () => {
      await media.expireRooms();
      await uploads.cleanup(Date.now(), media.isProcessing);
    })().catch(() => console.error('Could not clean up expired room data')).finally(() => { maintenance = null; });
  }, 3600_000);
  cleanup.unref();
  let closing;
  server.shutdown = () => {
    closing ??= (async () => {
      clearInterval(cleanup);
      const forceClose = setTimeout(() => server.closeAllConnections(), 1000);
      forceClose.unref();
      try {
        await Promise.all([closeRealtime(), media.stop(), uploads.stop(), maintenance]);
      } finally {
        clearTimeout(forceClose);
      }
      await store.flush();
    })();
    return closing;
  };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    try {
      process.loadEnvFile();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const config = readConfig();
    const server = await start(config);
    if (['info', 'debug'].includes(config.logLevel)) {
      console.info(`Watch Together listening on ${config.host}:${server.address().port}`);
    }
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => {
        server.shutdown().catch(() => {
          console.error('Server shutdown failed');
          process.exitCode = 1;
        });
      });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
