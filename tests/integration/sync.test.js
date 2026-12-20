import assert from 'node:assert/strict';
import { test } from 'node:test';
import { events } from '../../shared/protocol.js';
import { createRoom } from '../helpers/http.js';
import { fixture, uploadFixture, waitForMovie } from '../helpers/media.js';
import { connect, event, joinRoom } from '../helpers/socket.js';
import { testServer } from '../helpers/server.js';

test('play, hold, resume, seek, pause and stale movie handling over real sockets', async t => {
  const { url } = await testServer(t);
  const { roomId, cookie } = await createRoom(url);
  await uploadFixture(url, roomId, cookie, await fixture(t));
  const { movie } = await waitForMovie(url, roomId, cookie, 'ready');
  const a = await connect(t, url, roomId, cookie);
  const b = await connect(t, url, roomId, await joinRoom(url, roomId, 'Ria'));
  const command = (type, position, movieVersion = movie.version) => a.socket.timeout(3000).emitWithAck(
    events.playerCommand, { type, position, at: Date.now(), movieVersion },
  );
  const buffering = value => b.socket.timeout(3000).emitWithAck(events.playerBuffering, { buffering: value });
  const change = reason => event(a.socket, events.playerState, state => state.reason === reason);

  const play = Promise.all([change('play'), event(b.socket, events.playerState, state => state.reason === 'play')]);
  const accepted = await command('play', 2);
  const [stateA, stateB] = await play;
  assert.ok(stateA.version > a.init.playback.version);
  assert.deepEqual(stateA, stateB);
  assert.deepEqual(accepted, { ok: true, version: stateA.version });

  let hold = change('hold');
  assert.deepEqual(await buffering(true), { ok: true });
  const held = await hold;
  assert.equal(held.hold, 'buffering');
  assert.equal(held.playing, false);
  assert.deepEqual(await command('play', 2), { ok: true, version: held.version });

  const resume = change('resume');
  const releaseAt = Date.now();
  await buffering(false);
  const resumed = await resume;
  assert.equal(resumed.hold, null);
  assert.equal(resumed.playing, true);
  assert.ok(resumed.at >= releaseAt + 500 && resumed.at <= Date.now() + 500);

  hold = change('hold');
  await buffering(true);
  await hold;
  const seek = change('seek');
  await command('seek', 20);
  assert.equal((await seek).hold, 'buffering');

  const pause = change('pause');
  await command('pause', 20);
  assert.equal((await pause).hold, null);
  await buffering(false);
  assert.deepEqual(await command('play', 10, movie.version - 1), { ok: false, error: 'stale_movie' });
  const ping = await a.socket.timeout(3000).emitWithAck(events.clockPing, { t0: 321, rttMs: 15 });
  assert.equal(ping.t0, 321);
  assert.ok(Number.isSafeInteger(ping.serverNow));
});
