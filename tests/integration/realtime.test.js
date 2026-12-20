import assert from 'node:assert/strict';
import { test } from 'node:test';
import { events } from '../../shared/protocol.js';
import { createRoom } from '../helpers/http.js';
import { connect, event, joinRoom, socketFor } from '../helpers/socket.js';
import { testServer } from '../helpers/server.js';

const ack = (socket, name, payload) => socket.timeout(3000).emitWithAck(name, payload);

test('only a trusted proxy can forward the configured public origin', async t => {
  const origin = 'https://cinema.example.ts.net';
  for (const trust of ['0', '1']) {
    const { url } = await testServer(t, { TRUST_PROXY: trust, PUBLIC_URL: origin });
    const { roomId, cookie, setCookie } = await createRoom(url);
    assert.match(setCookie, /; Secure/);
    for (const candidate of ['https://other.example.ts.net', origin]) {
      const allowed = trust === '1' && candidate === origin;
      const socket = socketFor(t, url, roomId, cookie, candidate, { 'X-Forwarded-Host': new URL(candidate).host });
      const result = event(socket, allowed ? events.roomInit : 'connect_error');
      socket.connect();
      await result;
      assert.equal(socket.connected, allowed);
    }
  }
});

test('room initialization, name collisions, ordered chat and persisted history', async t => {
  const first = await testServer(t);
  const { url } = first;
  const { roomId, cookie, memberId } = await createRoom(url);
  const a = await connect(t, url, roomId, cookie);
  assert.deepEqual(a.init.you, { memberId, name: 'Maya' });
  assert.equal(a.init.members.length, 1);
  assert.equal(a.init.movie, null);
  assert.deepEqual(a.init.subtitles, []);
  assert.equal(a.init.playback.playing, false);
  assert.equal(a.init.playback.position, 0);
  assert.ok(Number.isSafeInteger(a.init.serverNow));

  const b = await connect(t, url, roomId, await joinRoom(url, roomId));
  assert.equal(b.init.you.name, 'Maya (2)');
  assert.equal(b.init.members.length, 2);
  const received = [[], []];
  for (const [index, { socket }] of [a, b].entries()) {
    socket.on(events.chatMessage, message => { if (message.kind === 'user') received[index].push(message.text); });
  }
  const delivered = [a, b].map(({ socket }) => event(socket, events.chatMessage, message => message.text === 'Second'));
  assert.deepEqual(await ack(a.socket, events.chatSend, { text: ' First ' }), { ok: true });
  assert.deepEqual(await ack(b.socket, events.chatSend, { text: 'Second' }), { ok: true });
  await Promise.all(delivered);
  assert.deepEqual(received, [['First', 'Second'], ['First', 'Second']]);
  const next = await connect(t, url, roomId, await joinRoom(url, roomId, 'Guest'));
  assert.deepEqual(next.init.chat.filter(message => message.kind === 'user').map(message => message.text), received[0]);
  assert.ok(next.init.chat.some(message => message.kind === 'system' && message.text === 'Maya (2) joined'));
  await first.close();
  const restarted = await testServer(t, { DATA_DIR: first.config.dataDir });
  const after = await connect(t, restarted.url, roomId, cookie);
  assert.deepEqual(after.init.chat.filter(message => message.kind === 'user').map(message => message.text), received[0]);
});

test('rate limits chat and rejects malformed acknowledgements safely', async t => {
  const { url } = await testServer(t);
  const { roomId, cookie } = await createRoom(url);
  const { socket } = await connect(t, url, roomId, cookie);
  for (const [payload, error] of [[{ text: 14 }, 'invalid_payload'], [{ text: ' \t' }, 'empty'], [{ text: 'x'.repeat(1001) }, 'too_long']]) {
    assert.deepEqual(await ack(socket, events.chatSend, payload), { ok: false, error });
  }
  for (let count = 0; count < 6; count++) {
    const result = await ack(socket, events.chatSend, { text: 'Hello' });
    assert.deepEqual(result, count < 5 ? { ok: true } : { ok: false, error: 'rate_limited' });
  }
});

test('replacement, room capacity and cookie and origin checks', async t => {
  const { url } = await testServer(t, { MAX_MEMBERS: '2' });
  const { roomId, cookie } = await createRoom(url);
  const a = await connect(t, url, roomId, cookie);
  const replaced = event(a.socket, events.sessionReplaced);
  const disconnected = event(a.socket, 'disconnect');
  const replacement = await connect(t, url, roomId, cookie);
  await replaced;
  await disconnected;
  assert.equal(replacement.init.you.memberId, a.init.you.memberId);
  const b = await connect(t, url, roomId, await joinRoom(url, roomId, 'Guest'));
  assert.equal(b.init.members.length, 2);
  for (const [session, origin, expected] of [
    [await joinRoom(url, roomId, 'Another'), url, 'room_full'],
    [`wt_${roomId}=invalid`, url, 'unauthorized'],
    [cookie, 'http://other.example', 'websocket error'],
  ]) {
    const socket = socketFor(t, url, roomId, session, origin);
    const refused = event(socket, 'connect_error');
    socket.connect();
    assert.equal((await refused).message, expected);
  }
});

test('reactions reach both viewers and enforce the allowlist and five per three seconds', async t => {
  const { url } = await testServer(t);
  const { roomId, cookie, memberId } = await createRoom(url);
  const a = await connect(t, url, roomId, cookie);
  const b = await connect(t, url, roomId, await joinRoom(url, roomId));
  const send = emoji => ack(a.socket, events.reactionSend, { emoji });
  assert.equal((await send('❌')).error, 'invalid_payload');
  const both = [a,b].map(({ socket }) => event(socket, events.reactionShow));
  assert.ok((await send('🍿')).ok);
  for (const result of await Promise.all(both)) assert.deepEqual(result, { emoji: '🍿', memberId });
  for (let i = 1; i < 5; i++) assert.ok((await send('😂')).ok);
  assert.equal((await send('😂')).error, 'rate_limited');
});
