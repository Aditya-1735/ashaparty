import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { events } from '../../shared/protocol.js';
import { createRoom, json } from '../helpers/http.js';
import { connect, event, joinRoom } from '../helpers/socket.js';
import { testServer } from '../helpers/server.js';

test('only the creator can lock and unlock shared playback and movie changes', async t => {
  const { url } = await testServer(t);
  const { roomId, cookie, memberId } = await createRoom(url);
  const guest = await joinRoom(url, roomId);
  const { socket } = await connect(t, url, roomId, guest);
  const api = `${url}/api/rooms/${roomId}`;
  const update = (cookie, controls) => fetch(api + '/settings', {
    method: 'PATCH', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ controls }),
  });
  const local = () => socket.timeout(3000).emitWithAck(events.movieSetLocal, {
    name: 'movie.mp4', sizeBytes: 100, durationSec: 50,
  });
  assert.ok((await local()).ok);
  assert.equal((await update(guest, 'host')).status, 403);
  for (const controls of ['host', 'everyone']) {
    const locked = controls === 'host';
    const changed = event(socket, events.roomSettings, data => data.controls === controls);
    assert.equal((await update(cookie, controls)).status, 200);
    assert.equal((await changed).hostId, memberId);
    const result = await socket.timeout(3000).emitWithAck(events.playerCommand, {
      type: 'play', position: 0, at: Date.now(), movieVersion: 1,
    });
    assert.equal(result.ok, !locked);
    if (locked) {
      assert.equal(result.error, 'host_only');
      assert.equal((await local()).error, 'host_only');
    }
    const options = json({ filename: 'new.mp4', sizeBytes: 1234 });
    options.headers.cookie = guest;
    const upload = await fetch(api + '/upload', options);
    const remove = await fetch(api + '/movie', { method: 'DELETE', headers: { cookie: guest } });
    assert.equal(upload.status, locked ? 403 : 201);
    assert.equal(remove.status, locked ? 403 : 204);
    if (locked) {
      assert.equal((await upload.json()).error.code, 'host_only');
      assert.equal((await remove.json()).error.code, 'host_only');
      assert.equal((await fetch(api, { method: 'DELETE', headers: { cookie: guest } })).status, 403);
    }
  }
});

test('legacy rooms keep shared controls without a host', async t => {
  const first = await testServer(t);
  const { roomId, cookie } = await createRoom(first.url);
  await first.close();
  const path = join(first.config.dataDir, 'rooms', roomId, 'room.json');
  const room = JSON.parse(await readFile(path, 'utf8'));
  delete room.hostId;
  delete room.controls;
  await writeFile(path, JSON.stringify(room));
  const second = await testServer(t, { DATA_DIR: first.config.dataDir });
  const { socketFor } = await import('../helpers/socket.js');
  const socket = socketFor(t, second.url, roomId, cookie);
  const settings = event(socket, events.roomSettings);
  socket.connect();
  assert.deepEqual(await settings, { controls: 'everyone', hostId: null });
});
