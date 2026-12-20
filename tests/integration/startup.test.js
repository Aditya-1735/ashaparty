import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { temporaryData, testServer } from '../helpers/server.js';

test('the real server answers the health check', async t => {
  const { url } = await testServer(t);
  const response = await fetch(`${url}/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});

test('the entry point exits nonzero and identifies unavailable ffmpeg', async t => {
  const dir = await temporaryData(t);
  await assert.rejects(
    promisify(execFile)(process.execPath, ['server/index.js'], {
      env: { ...process.env, DATA_DIR: dir, FFMPEG_PATH: join(dir, 'missing-ffmpeg') },
    }),
    error => error.code === 1 && /FFMPEG_PATH.*missing-ffmpeg/.test(error.stderr),
  );
});
