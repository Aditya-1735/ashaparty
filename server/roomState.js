import { applyCommand, expectedPosition } from '../shared/sync.js';

const ok = { ok: true };

function clockText(position) {
  const seconds = Math.floor(position);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function createRoomState(store, config, membersFor, broadcast) {
  const timers = new Map();
  const seeks = new Map();
  const clearTimer = room => {
    clearTimeout(timers.get(room.id));
    timers.delete(room.id);
  };

  function publish(room, by, reason) {
    const { resumeAfterHold: _resume, ...state } = room.playback;
    broadcast(room, { ...state, by, reason });
  }

  function save(room, by, reason) {
    store.schedule(room);
    publish(room, by, reason);
  }

  function resume(room) {
    clearTimer(room);
    const previous = room.playback;
    if (!previous.hold || !previous.resumeAfterHold) return;
    room.playback = {
      ...previous, playing: true, at: Date.now() + 500, version: previous.version + 1,
      hold: null, resumeAfterHold: false,
    };
    save(room, null, 'resume');
  }

  function recheck(room) {
    if (room.movie?.status !== 'ready') return;
    const buffering = [...membersFor(room).values()].some(member => member.buffering);
    const previous = room.playback;
    if (!buffering && previous.hold) resume(room);
    if (!buffering || !previous.playing || previous.hold) return;
    const now = Date.now();
    room.playback = {
      playing: false, position: expectedPosition(previous, now, room.movie.durationSec),
      at: now, version: previous.version + 1, hold: 'buffering', resumeAfterHold: true,
    };
    const timer = setTimeout(() => resume(room), config.holdTimeoutMs);
    timer.unref();
    timers.set(room.id, timer);
    save(room, null, 'hold');
  }

  function notice(room, text) {
    store.system(room, text).catch(() => console.error('Could not store a playback notice'));
  }

  function commandNotice(room, member, command) {
    const key = `${room.id}:${member.memberId}`;
    const previous = seeks.get(key);
    if (previous) clearTimeout(previous.timer);
    if (command.type === 'countdown') return notice(room, member.name + ' started a countdown');
    const time = clockText(command.position);
    if (command.type === 'seek') {
      const text = `${member.name} sought to ${time}`;
      const timer = setTimeout(() => {
        seeks.delete(key);
        notice(room, text);
      }, 3000);
      timer.unref();
      seeks.set(key, { room, timer, text });
      return;
    }
    if (previous) {
      seeks.delete(key);
      notice(room, previous.text);
    }
    notice(room, `${member.name} ${command.type === 'play' ? 'played' : 'paused'} at ${time}`);
  }

  function clearSeeks(room) {
    for (const [key, pending] of seeks) {
      if (pending.room !== room) continue;
      clearTimeout(pending.timer);
      seeks.delete(key);
    }
  }

  return {
    recheck,
    command(room, member, command) {
      const movie = room.movie;
      if (movie?.status !== 'ready') return { ok: false, error: 'no_movie' };
      if (movie.version !== command.movieVersion) return { ok: false, error: 'stale_movie' };
      if (command.position > movie.durationSec) return { ok: false, error: 'invalid_payload' };
      const now = Date.now();
      const next = applyCommand(room.playback, command, now);
      room.lastActiveAt = now;
      if (next !== room.playback) {
        room.playback = next;
        if (!next.hold) clearTimer(room);
        save(room, member.memberId, command.type);
        commandNotice(room, member, command);
      } else store.schedule(room);
      return { ok: true, version: next.version };
    },
    report(room, member, buffering) {
      if (room.movie?.status !== 'ready') return ok;
      if (room.movie.kind === 'local' && !member.hasFile) return ok;
      if (member.buffering !== buffering) {
        member.buffering = buffering;
        recheck(room);
      }
      return ok;
    },
    reset(room) {
      clearTimer(room);
      clearSeeks(room);
      publish(room, null, 'movie');
    },
    remove(room) {
      clearTimer(room);
      clearSeeks(room);
    },
    stop() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const pending of seeks.values()) {
        clearTimeout(pending.timer);
        notice(pending.room, pending.text);
      }
      seeks.clear();
    },
  };
}
