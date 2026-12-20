import { reactions } from '../shared/protocol.js';
import { Server } from 'socket.io';
import { canControl, chatText, clockPing, events, hasFields, isRoomId, localMovie, memberFile, playerBuffering, playerCommand } from '../shared/protocol.js';
import { createRoomState } from './roomState.js';

function sameOrigin(request, accept, proxyOrigin) {
  const { origin, host } = request.headers;
  const url = typeof origin === 'string' ? URL.parse(origin) : null;
  const forwarded = request.headers['x-forwarded-host'];
  accept(null, Boolean(url && ['http:', 'https:'].includes(url.protocol)
    && url.origin === origin && (url.host === host?.toLowerCase()
      || (origin === proxyOrigin && url.host === forwarded?.toLowerCase()))));
}

export function slidingLimit(count, windowMs) {
  let hits = [];
  return () => {
    const now = Date.now();
    hits = hits.filter(at => now - at < windowMs);
    if (hits.length >= count) return false;
    hits.push(now);
    return true;
  };
}

function nameFor(name, members) {
  const taken = new Set([...members.values()].map(member => member.name));
  let candidate = name;
  for (let suffix = 2; taken.has(candidate); suffix++) {
    const label = ` (${suffix})`;
    candidate = [...name].slice(0, 24 - label.length).join('') + label;
  }
  return candidate;
}

function system(store, room, message) {
  store.system(room, message).catch(() => console.error('Could not store a room notice'));
}

export function bind(socket, event, validate, handle) {
  socket.on(event, async (...args) => {
    const ack = args.at(-1);
    if (typeof ack !== 'function') return;
    if (!socket.data.canAct()) return ack({ ok: false, error: 'room_not_found' });
    if (args.length !== 2) return ack({ ok: false, error: 'invalid_payload' });
    const { value, error } = validate(args[0]);
    if (error) return ack({ ok: false, error });
    try {
      ack(await handle(value));
    } catch {
      ack({ ok: false, error: 'server_error' });
    }
  });
}

export function attachRealtime(server, config, store, auth, media) {
  const proxyOrigin = config.trustProxy && config.publicUrl && new URL(config.publicUrl).origin;
  const io = new Server(server, {
    transports: ['websocket'], perMessageDeflate: false, maxHttpBufferSize: 16384,
    pingInterval: 10000, pingTimeout: 10000,
    allowRequest: (request, accept) => sameOrigin(request, accept, proxyOrigin),
  });
  const rooms = new Map();
  const pending = new Map();
  const movieTimers = new Map();
  const limitedAt = new Map();
  const moviePlayback = new WeakMap();
  for (const room of store.rooms.values()) {
    moviePlayback.set(room, { movie: room.movie, version: room.playback.version });
  }
  const membersFor = room => rooms.get(room.id) ?? new Map();
  const list = room => [...membersFor(room).values()].map(({ socketId: _socket, ...member }) => member);
  const broadcast = (room, event, payload) => io.to(room.id).emit(event, payload);
  const presence = room => broadcast(room, events.memberUpdate, { members: list(room) });
  const settings = ({ controls, hostId }) => ({ controls, hostId });
  store.events.on('settings', room => broadcast(room, events.roomSettings, settings(room)));
  const playback = createRoomState(store, config, membersFor, (room, state) => broadcast(room, events.playerState, state));
  let stopping = false;

  function activity(room) {
    room.lastActiveAt = Date.now();
    store.schedule(room);
  }

  function movie(room, immediate) {
    const emit = () => {
      movieTimers.delete(room.id);
      limitedAt.set(room.id, Date.now());
      broadcast(room, events.movieStatus, { movie: room.movie, subtitles: room.subtitles });
      if (moviePlayback.get(room)?.movie !== room.movie
        && moviePlayback.get(room)?.version !== room.playback.version) {
        moviePlayback.set(room, { movie: room.movie, version: room.playback.version });
        for (const member of membersFor(room).values()) {
          member.buffering = false;
          member.hasFile = false;
        }
        playback.reset(room);
        presence(room);
      }
    };
    const wait = 1000 - (Date.now() - (limitedAt.get(room.id) ?? 0));
    if (immediate || wait <= 0) {
      clearTimeout(movieTimers.get(room.id));
      emit();
    } else if (!movieTimers.has(room.id)) {
      const timer = setTimeout(emit, wait);
      timer.unref();
      movieTimers.set(room.id, timer);
    }
  }

  io.use((socket, next) => {
    const credentials = socket.handshake.auth;
    if (!hasFields(credentials, ['roomId']) || !isRoomId(credentials.roomId)) return next(new Error('unauthorized'));
    const id = credentials.roomId;
    const identity = auth.verify(socket.handshake.headers.cookie, id);
    if (!identity) return next(new Error('unauthorized'));
    if (!store.active(store.rooms.get(id))) return next(new Error('room_not_found'));
    const connected = rooms.get(id) ?? new Map();
    const reserved = pending.get(id) ?? new Map();
    const total = new Set([...connected.keys(), ...reserved.keys()]);
    if (!total.has(identity.memberId) && total.size >= config.maxMembers) return next(new Error('room_full'));

    const release = () => {
      if (reserved.get(identity.memberId) === socket.id) reserved.delete(identity.memberId);
      if (!reserved.size) pending.delete(id);
    };
    reserved.set(identity.memberId, socket.id);
    pending.set(id, reserved);
    socket.conn.once('close', release);
    socket.data = { identity, release, id };
    next();
  });

  io.on('connection', socket => {
    const { identity, release, id } = socket.data;
    release();
    socket.conn.off('close', release);
    const room = store.rooms.get(id);
    if (!store.active(room) || stopping) return socket.disconnect(true);
    socket.data.canAct = () => !stopping && store.active(room);
    const members = membersFor(room);
    const prior = members.get(identity.memberId);
    const member = {
      memberId: identity.memberId, name: prior?.name ?? nameFor(identity.name, members),
      socketId: socket.id, buffering: room.movie?.status === 'ready' && room.movie.kind === 'server'
        && (room.playback.playing || Boolean(room.playback.hold)), hasFile: false, rttMs: 0,
    };
    members.set(member.memberId, member);
    rooms.set(room.id, members);
    socket.join(room.id);
    if (prior) {
      const previous = io.sockets.sockets.get(prior.socketId);
      previous?.emit(events.sessionReplaced);
      previous?.disconnect(true);
    }

    activity(room);
    socket.emit(events.roomInit, {
      you: { memberId: member.memberId, name: member.name },
      members: list(room), movie: room.movie, subtitles: room.subtitles,
      playback: room.playback, serverNow: Date.now(), chat: store.chat(room),
    });
    socket.emit(events.roomSettings, settings(room));
    presence(room);
    if (!prior) system(store, room, `${member.name} joined`);
    playback.recheck(room);

    const allowReaction = slidingLimit(5, 3000);
    bind(socket, events.reactionSend, value => hasFields(value, ['emoji']) && reactions.includes(value.emoji)
      ? { value } : { error: 'invalid_payload' }, ({ emoji }) => {
      if (!allowReaction()) return { ok: false, error: 'rate_limited' };
      broadcast(room, events.reactionShow, { memberId: member.memberId, emoji });
      return { ok: true };
    });
    const allowChat = slidingLimit(5, 3000);
    const allowCommand = slidingLimit(10, 1000);
    const capsKeys = ['h264_10bit', 'hevc', 'vp9', 'av1'];
    bind(socket, events.memberCaps, value => hasFields(value, capsKeys)
      && Object.values(value).every(item => item === null || typeof item === 'boolean')
      ? { value } : { error: 'invalid_payload' }, caps => {
      if (member.caps) return { ok: false, error: 'already_reported' };
      member.caps = caps;
      presence(room);
      return { ok: true };
    });
    bind(socket, events.chatSend, chatText, async text => {
      if (!allowChat()) return { ok: false, error: 'rate_limited' };
      activity(room);
      await store.userMessage(room, member, text);
      return { ok: true };
    });
    bind(socket, events.clockPing, clockPing, ({ t0, rttMs }) => {
      if (member.rttMs !== rttMs) {
        member.rttMs = rttMs;
        presence(room);
      }
      return { ok: true, t0, serverNow: Date.now() };
    });
    bind(socket, events.playerCommand, playerCommand, command => {
      if (!canControl(room, member.memberId)) return { ok: false, error: 'host_only' };
      if (!allowCommand()) return { ok: false, error: 'rate_limited' };
      return playback.command(room, member, command);
    });
    bind(socket, events.playerBuffering, playerBuffering, ({ buffering }) => {
      const before = member.buffering;
      const response = playback.report(room, member, buffering);
      if (before !== member.buffering) presence(room);
      return response;
    });
    bind(socket, events.movieSetLocal, localMovie, async movie => {
      if (!canControl(room, member.memberId)) return { ok: false, error: 'host_only' };
      try {
        await media.setLocal(room, movie);
        return { ok: true };
      } catch (error) {
        if (error.status === 409) return { ok: false, error: error.code };
        throw error;
      }
    });
    bind(socket, events.memberFile, memberFile, ({ ready }) => {
      if (room.movie?.kind !== 'local') return { ok: false, error: 'not_local' };
      if (member.hasFile !== ready) {
        member.hasFile = ready;
        if (!ready) member.buffering = false;
        playback.recheck(room);
        presence(room);
      }
      return { ok: true };
    });

    socket.on('disconnect', () => {
      if (members.get(member.memberId)?.socketId !== socket.id) return;
      members.delete(member.memberId);
      if (!members.size) rooms.delete(room.id);
      if (stopping || !store.active(room)) return;
      playback.recheck(room);
      presence(room);
      system(store, room, `${member.name} left`);
    });
  });

  store.events.on('movie', movie);
  store.events.on('message', (room, message) => broadcast(room, events.chatMessage, message));
  store.events.on('removed', room => {
    clearTimeout(movieTimers.get(room.id));
    movieTimers.delete(room.id);
    limitedAt.delete(room.id);
    playback.remove(room);
    broadcast(room, events.roomDeleted);
    io.in(room.id).disconnectSockets(true);
  });

  return async function closeRealtime() {
    stopping = true;
    playback.stop();
    for (const timer of movieTimers.values()) clearTimeout(timer);
    movieTimers.clear();
    await io.close();
  };
}
