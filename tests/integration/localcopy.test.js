import assert from 'node:assert/strict';
import { test } from 'node:test';
import { events } from '../../shared/protocol.js';
import { createRoom, json } from '../helpers/http.js';
import { connect, event, joinRoom } from '../helpers/socket.js';
import { testServer } from '../helpers/server.js';

test('local movie validates the reference, resets playback and announces file readiness', async t => {
  const { url } = await testServer(t);
  const { roomId, cookie, memberId } = await createRoom(url);
  const a = await connect(t, url, roomId, cookie);
  const b = await connect(t, url, roomId, await joinRoom(url, roomId, 'Ria'));
  const send = (name, payload) => a.socket.timeout(3000).emitWithAck(name, payload);
  const reference = { name: 'Movie.mkv', sizeBytes: 1000, durationSec: 30 };
  for (const bad of [{ ...reference, name: 'x'.repeat(256) }, { ...reference, sizeBytes: -1 },
    { ...reference, sizeBytes: 1.1 }, { ...reference, durationSec: 0 },
    { ...reference, durationSec: 86401 }, { ...reference, durationSec: NaN }, { name: 'Missing' }]) {
    assert.deepEqual(await send(events.movieSetLocal, bad), { ok: false, error: 'invalid_payload' });
  }
  assert.deepEqual(await send(events.memberFile, { ready: true }), { ok: false, error: 'not_local' });

  const announced = event(b.socket, events.movieStatus, value => value.movie?.kind === 'local');
  const reset = event(b.socket, events.playerState, value => value.reason === 'movie');
  assert.deepEqual(await send(events.movieSetLocal, reference), { ok: true });
  const { movie } = await announced;
  assert.deepEqual(movie, {
    kind: 'local', status: 'ready', version: 1, originalName: reference.name,
    sizeBytes: reference.sizeBytes, durationSec: reference.durationSec,
  });
  assert.equal((await reset).position, 0);
  const member = event(b.socket, events.memberUpdate, value => value.members.some(m => m.memberId === memberId && m.hasFile));
  assert.deepEqual(await send(events.memberFile, { ready: true }), { ok: true });
  assert.equal((await member).members.find(m => m.memberId === memberId).hasFile, true);
  const missingMedia = await fetch(`${url}/media/${roomId}/movie.mp4?v=1`, { headers: { cookie } });
  assert.equal(missingMedia.status, 404);

  const replacement = event(b.socket, events.movieStatus, value => value.movie?.status === 'uploading');
  const startUpload = json({ filename: 'replacement.mp4', sizeBytes: 12 });
  startUpload.headers.cookie = cookie;
  const response = await fetch(`${url}/api/rooms/${roomId}/upload`, startUpload);
  assert.equal(response.status, 201);
  assert.equal((await replacement).movie.kind, 'server');
  const localAgain = event(b.socket, events.movieStatus, value => value.movie?.kind === 'local');
  assert.deepEqual(await send(events.movieSetLocal, reference), { ok: true });
  assert.equal((await localAgain).movie.version, 2);
});
