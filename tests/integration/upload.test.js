import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, stat, utimes } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createUploads } from '../../server/upload.js';
import { openStore } from '../../server/store.js';
import { createRoom, json } from '../helpers/http.js';
import { testServer } from '../helpers/server.js';

const MiB = 1024 ** 2;

async function startUpload(t) {
  const server = await testServer(t, { UPLOAD_CHUNK_MB: '4', MAX_UPLOAD_GB: '1' });
  const { roomId, cookie } = await createRoom(server.url);
  const base = `${server.url}/api/rooms/${roomId}/upload`;
  function init(sizeBytes, filename = 'sample.mp4') {
    const options = json({ filename, sizeBytes });
    options.headers.cookie = cookie;
    return fetch(base, options);
  }
  const part = id => join(server.config.dataDir, 'rooms', roomId, 'uploads', `${id}.part`);
  return { ...server, base, cookie, init, part };
}

function headers(cookie, offset, size) {
  return {
    cookie, 'Upload-Offset': String(offset), 'Content-Type': 'application/octet-stream',
    'Content-Length': String(size),
  };
}

function patch(url, cookie, offset, body) {
  return fetch(url, { method: 'PATCH', headers: headers(cookie, offset, body.length), body });
}

test('60 MiB upload resumes after an interrupted chunk with the same hash', async t => {
  const { base, cookie, init, part } = await startUpload(t);
  const bytes = randomBytes(60 * MiB);
  const response = await init(bytes.length);
  assert.equal(response.status, 201);
  const { uploadId, chunkBytes, offset } = await response.json();
  assert.equal(chunkBytes, 4 * MiB);
  assert.equal(offset, 0);
  const url = `${base}/${uploadId}`;

  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    if (offset === chunkBytes) {
      const interrupted = request(url, { method: 'PATCH', headers: headers(cookie, offset, chunkBytes) });
      interrupted.on('error', () => {});
      interrupted.write(bytes.subarray(offset, offset + chunkBytes / 2));
      try {
        const deadline = Date.now() + 4000;
        while ((await stat(part(uploadId))).size < offset + chunkBytes / 2 && Date.now() < deadline) {
          await delay(15);
        }
        assert.equal((await stat(part(uploadId))).size, offset + chunkBytes / 2);
        const status = await fetch(url, { headers: { cookie } });
        assert.deepEqual(await status.json(), { offset, sizeBytes: bytes.length });
        const concurrent = await patch(url, cookie, offset, Buffer.alloc(1));
        assert.equal(concurrent.status, 409);
        assert.deepEqual(await concurrent.json(), { offset });
      } finally {
        interrupted.destroy();
      }
    }

    const end = offset + chunkBytes;
    const deadline = Date.now() + 4000;
    let result;
    do {
      result = await patch(url, cookie, offset, bytes.subarray(offset, end));
      if (result.status !== 409) break;
      assert.deepEqual(await result.json(), { offset });
      await delay(15);
    } while (Date.now() < deadline);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { offset: end });
  }
  const hash = value => createHash('sha256').update(value).digest('hex');
  assert.equal(hash(await readFile(part(uploadId))), hash(bytes));
});

test('invalid offsets, oversize uploads and upload replacement', async t => {
  const { base, cookie, init, part } = await startUpload(t);
  assert.equal((await init(1024 * MiB + 1)).status, 413);
  const first = await (await init(4)).json();
  const url = `${base}/${first.uploadId}`;
  const wrong = await patch(url, cookie, 1, Buffer.alloc(1));
  assert.equal(wrong.status, 409);
  assert.deepEqual(await wrong.json(), { offset: 0 });
  const second = await (await init(8)).json();
  assert.notEqual(second.uploadId, first.uploadId);
  assert.equal((await fetch(url, { headers: { cookie } })).status, 404);
  await assert.rejects(stat(part(first.uploadId)), { code: 'ENOENT' });
});

test('cleanup removes part files after 24 hours of inactivity', async t => {
  const { config, close, init, part } = await startUpload(t);
  const { uploadId } = await (await init(4)).json();
  await close();
  const clock = new Date('2026-01-01T00:00:00Z');
  await utimes(part(uploadId), clock, clock);
  const store = await openStore(config.dataDir);
  const uploads = createUploads(config, store);
  await uploads.cleanup(clock.getTime() + 23 * 3600_000);
  await stat(part(uploadId));
  await uploads.cleanup(clock.getTime() + 24 * 3600_000);
  await assert.rejects(stat(part(uploadId)), { code: 'ENOENT' });
  assert.equal([...store.rooms.values()][0].movie.status, 'failed');
  assert.equal([...store.rooms.values()][0].upload, undefined);
});
