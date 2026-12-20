import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRoom, json, password } from '../helpers/http.js';
import { testServer } from '../helpers/server.js';

test('create issues a room-scoped cookie with the required attributes', async t => {
  const { url, config } = await testServer(t, { PUBLIC_URL: 'https://watch.example.com' });
  const { roomId, memberId, setCookie, cookie } = await createRoom(url);
  assert.match(roomId, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/);
  assert.match(memberId, /^[a-f0-9]{32}$/);
  for (const token of [`wt_${roomId}=`, 'Path=/', 'Max-Age=2592000', 'HttpOnly', 'SameSite=Lax', 'Secure']) {
    assert.ok(setCookie.includes(token));
  }
  const response = await fetch(`${url}/api/rooms/${roomId}`, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    id: roomId, movie: null, subtitles: [],
    limits: { chunkBytes: config.chunkBytes, maxUploadBytes: config.maxUploadBytes },
  });
  const room = JSON.parse(await readFile(join(config.dataDir, 'rooms', roomId, 'room.json'), 'utf8'));
  assert.notEqual(room.passwordHash, password);
  assert.equal(Buffer.from(room.passwordHash.split(':')[0], 'base64').length, 16);
  assert.equal(Buffer.from(room.passwordHash.split(':')[1], 'base64').length, 64);
});

test('wrong password is 401 and the 11th join in a minute is 429', async t => {
  const { url } = await testServer(t);
  const { roomId } = await createRoom(url);
  for (let attempt = 1; attempt <= 11; attempt++) {
    const response = await fetch(`${url}/api/rooms/${roomId}/join`, json({
      name: 'Guest', password: 'incorrect',
    }));
    assert.equal(response.status, attempt === 11 ? 429 : 401);
    assert.equal((await response.json()).error.code, attempt === 11 ? 'rate_limited' : 'wrong_password');
  }
});

test('a cookie for one room cannot authenticate for another', async t => {
  const { url } = await testServer(t);
  const a = await createRoom(url);
  const b = await createRoom(url);
  for (const cookie of [a.cookie, a.cookie.replace(`wt_${a.roomId}`, `wt_${b.roomId}`)]) {
    const response = await fetch(`${url}/api/rooms/${b.roomId}`, { headers: { cookie } });
    assert.equal(response.status, 401);
  }
});

test('a room and its signing key survive a restart', async t => {
  const first = await testServer(t);
  const { roomId, cookie } = await createRoom(first.url);
  await first.close();
  const { url } = await testServer(t, { DATA_DIR: first.config.dataDir });
  const priorSession = await fetch(`${url}/api/rooms/${roomId}`, { headers: { cookie } });
  assert.equal(priorSession.status, 200);
  const joined = await fetch(`${url}/api/rooms/${roomId}/join`, json({ name: 'Guest', password }));
  assert.equal(joined.status, 200);
  assert.match((await joined.json()).memberId, /^[a-f0-9]{32}$/);
});
