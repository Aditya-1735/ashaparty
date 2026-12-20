import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { runMediaProcess } from '../../server/media.js';
import { events } from '../../shared/protocol.js';
import { createRoom, json, password } from '../helpers/http.js';
import { testServer } from '../helpers/server.js';
import { connect, event } from '../helpers/socket.js';

test('app name is escaped in both page titles and wordmarks', async t => {
  const { url } = await testServer(t, { APP_NAME: '<b>x</b>' });
  for (const path of ['/', '/room/ABCD2345']) {
    const html = await (await fetch(url + path)).text();
    assert.equal(html.includes('<b>x</b>'), false);
    assert.equal(html.split('&lt;b&gt;x&lt;/b&gt;').length, 3);
  }
});

test('page CSP and create limits use the expected security settings', async t => {
  const { url } = await testServer(t, { TRUST_PROXY: '1', PUBLIC_URL: 'https://watch.example.com' });
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Watch Together<\/title>/);
  const directives = page.headers.get('content-security-policy').split(';').map(value => value.trim());
  assert.deepEqual(directives, [
    "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
    "media-src 'self' blob:", "connect-src 'self' ws: wss:", "frame-ancestors 'none'",
  ]);
  assert.match(page.headers.get('strict-transport-security'), /^max-age=\d+/);
  assert.equal(page.headers.get('access-control-allow-origin'), null);
  const endpoint = `${url}/api/rooms`;
  const options = json({ name: 'Maya', password });
  options.headers['X-Forwarded-For'] = '192.0.2.10';
  for (let attempt = 1; attempt <= 11; attempt++) {
    const response = await fetch(endpoint, options);
    assert.equal(response.status, attempt === 11 ? 429 : 201);
    await response.json();
  }
  options.headers['X-Forwarded-For'] = '192.0.2.11';
  assert.equal((await fetch(endpoint, options)).status, 201);
});

test('startup expires idle rooms at the configured age and retains recent rooms', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const first = await testServer(t, { ROOM_TTL_DAYS: '1' });
  const expired = await createRoom(first.url);
  t.mock.timers.tick(first.config.roomTtlMs - 1);
  const kept = await createRoom(first.url);
  await first.close();
  t.mock.timers.tick(1);

  const next = await testServer(t, { ROOM_TTL_DAYS: '1', DATA_DIR: first.config.dataDir });
  const old = await fetch(`${next.url}/api/rooms/${expired.roomId}`, { headers: { cookie: expired.cookie } });
  const recent = await fetch(`${next.url}/api/rooms/${kept.roomId}`, { headers: { cookie: kept.cookie } });
  assert.equal(old.status, 404);
  assert.equal(recent.status, 200);
  await assert.rejects(stat(join(first.config.dataDir, 'rooms', expired.roomId)), { code: 'ENOENT' });
});

test('deleting a room disconnects viewers, and graceful shutdown flushes pending room and chat writes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { url, config, close } = await testServer(t);
  const gone = await createRoom(url);
  const { socket: deleted } = await connect(t, url, gone.roomId, gone.cookie);
  const removal = event(deleted, events.roomDeleted);
  const exit = event(deleted, 'disconnect');
  const result = await fetch(`${url}/api/rooms/${gone.roomId}`, {
    method: 'DELETE', headers: { cookie: gone.cookie },
  });
  assert.equal(result.status, 204);
  await Promise.all([removal, exit]);

  const kept = await createRoom(url);
  const path = join(config.dataDir, 'rooms', kept.roomId);
  const before = JSON.parse(await readFile(join(path, 'room.json'), 'utf8'));
  t.mock.timers.tick(1);
  const { socket: keptSocket } = await connect(t, url, kept.roomId, kept.cookie);
  const stopped = event(keptSocket, 'disconnect');
  await close();
  await stopped;
  const after = JSON.parse(await readFile(join(path, 'room.json'), 'utf8'));
  assert.ok(after.lastActiveAt > before.lastActiveAt);
  assert.match(await readFile(join(path, 'chat.jsonl'), 'utf8'), /Maya joined/);
});

test('the media runner waits for a live ffmpeg process to close after cancellation', { timeout: 8000 }, async () => {
  const controller = new AbortController();
  const reason = new Error('Shutdown requested');
  let wasRunning = false;
  const processFinished = runMediaProcess(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi',
    '-i', 'testsrc2=size=64x64:rate=5', '-f', 'null', '-progress', 'pipe:1', '-',
  ], {
    timeout: 5000,
    signal: controller.signal,
    progress() {
      wasRunning = true;
      controller.abort(reason);
    },
  });
  await assert.rejects(processFinished, error => error === reason);
  assert.equal(wasRunning, true);
});
