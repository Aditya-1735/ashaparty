import { randomInt, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isRoomId, ROOM_ALPHABET } from '../shared/protocol.js';

/** @param {number} at @param {number} version */
export function pausedPlayback(at, version = 0, position = 0) {
  return { playing: false, position, at, version, hold: null, resumeAfterHold: false };
}

/** @param {string} dataDir */
export async function openStore(dataDir) {
  const root = join(dataDir, 'rooms');
  await mkdir(root, { recursive: true });
  const rooms = new Map();
  const events = new EventEmitter();
  const roomDir = room => join(root, room.id);

  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isRoomId(entry.name)) continue;
    let room;
    try {
      room = JSON.parse(await readFile(join(root, entry.name, 'room.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (room.id !== entry.name) throw new Error('Room record does not match its directory');
    room.playback = pausedPlayback(Date.now(), room.playback.version, room.playback.position);
    rooms.set(room.id, room);
  }

  const timers = new Map();
  const writes = new Map();

  function save(room) {
    clearTimeout(timers.get(room.id));
    timers.delete(room.id);
    const dir = roomDir(room);
    const temp = join(dir, 'room.json.tmp');
    const snapshot = JSON.stringify(room);
    const pending = (writes.get(room.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      await writeFile(temp, snapshot, { mode: 0o600 });
      await rename(temp, join(dir, 'room.json'));
    });
    writes.set(room.id, pending);
    const removePending = () => {
      if (writes.get(room.id) === pending) writes.delete(room.id);
    };
    pending.then(removePending, removePending);
    return pending;
  }

  return {
    rooms,
    events,
    roomDir,
    async system(room, text) {
      const message = { id: randomUUID(), kind: 'system', memberId: null, name: 'System', text, at: Date.now() };
      await appendFile(join(roomDir(room), 'chat.jsonl'), `${JSON.stringify(message)}\n`, { mode: 0o600 });
      events.emit('message', room, message);
    },
    async remove(room) {
      clearTimeout(timers.get(room.id));
      timers.delete(room.id);
      await writes.get(room.id)?.catch(() => {});
      await rm(roomDir(room), { recursive: true, force: true });
      rooms.delete(room.id);
      events.emit('removed', room);
    },
    /** @param {string} passwordHash */
    async create(passwordHash) {
      let id;
      for (;;) {
        id = Array.from({ length: 8 }, () => ROOM_ALPHABET[randomInt(ROOM_ALPHABET.length)]).join('');
        try {
          await mkdir(roomDir({ id }), { mode: 0o700 });
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
      const now = Date.now();
      const room = {
        id, passwordHash, createdAt: now, lastActiveAt: now,
        movie: null, subtitles: [], playback: pausedPlayback(now),
      };
      await save(room);
      rooms.set(id, room);
      return room;
    },
    save,
    schedule(room) {
      clearTimeout(timers.get(room.id));
      const timer = setTimeout(() => {
        save(room).catch(() => console.error('Could not persist room changes'));
      }, 500);
      timer.unref();
      timers.set(room.id, timer);
    },
    async flush() {
      const pending = [...timers.keys()].map(id => save(rooms.get(id)));
      await Promise.all([...writes.values(), ...pending]);
    },
  };
}
