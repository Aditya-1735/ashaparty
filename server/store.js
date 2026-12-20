import { randomInt, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFile, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isRoomId, ROOM_ALPHABET } from '../shared/protocol.js';

/** @param {number} at @param {number} version */
export function pausedPlayback(at, version = 0, position = 0) {
  return { playing: false, position, at, version, hold: null, resumeAfterHold: false };
}

async function loadChat(path) {
  let file;
  try {
    file = await open(path, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  try {
    let offset = (await file.stat()).size;
    let lines = 0;
    const chunks = [];
    while (offset > 0 && lines < 201) {
      const chunk = Buffer.alloc(Math.min(offset, 32 * 1024));
      offset -= chunk.length;
      const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
      chunks.unshift(chunk.subarray(0, bytesRead));
      for (let index = 0; index < bytesRead; index++) if (chunk[index] === 10) lines++;
    }
    return Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).slice(-200).flatMap(line => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  } finally {
    await file.close();
  }
}

/** @param {string} dataDir */
export async function openStore(dataDir) {
  const root = join(dataDir, 'rooms');
  await mkdir(root, { recursive: true });
  const rooms = new Map();
  const events = new EventEmitter();
  const history = new Map();
  const chatWrites = new Map();
  const deleting = new Set();
  const roomDir = room => join(root, room.id);
  const active = room => Boolean(room && rooms.get(room.id) === room && !deleting.has(room.id));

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
    room.hostId ??= null;
    if (room.movie) room.movie.hasPoster ??= false;
    room.controls = room.hostId && room.controls === 'host' ? 'host' : 'everyone';
    room.playback = pausedPlayback(Date.now(), room.playback.version, room.playback.position);
    rooms.set(room.id, room);
    history.set(room.id, await loadChat(join(roomDir(room), 'chat.jsonl')));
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

  function addMessage(room, kind, member, text) {
    if (!active(room)) return Promise.reject(new Error('Room is unavailable'));
    const message = {
      id: randomUUID(), kind, memberId: member?.memberId ?? null,
      name: member?.name ?? 'System', text, at: Date.now(),
    };
    const prior = chatWrites.get(room.id) ?? Promise.resolve();
    const write = prior.catch(() => {}).then(async () => {
      await appendFile(join(roomDir(room), 'chat.jsonl'), `${JSON.stringify(message)}\n`, { mode: 0o600 });
      const chat = history.get(room.id) ?? [];
      chat.push(message);
      if (chat.length > 200) chat.shift();
      history.set(room.id, chat);
      events.emit('message', room, message);
    });
    chatWrites.set(room.id, write);
    const clear = () => { if (chatWrites.get(room.id) === write) chatWrites.delete(room.id); };
    write.then(clear, clear);
    return write;
  }

  return {
    rooms,
    events,
    roomDir,
    active,
    chat: room => history.get(room.id) ?? [],
    system: (room, text) => addMessage(room, 'system', null, text),
    userMessage: (room, member, text) => addMessage(room, 'user', member, text),
    async remove(room) {
      clearTimeout(timers.get(room.id));
      timers.delete(room.id);
      deleting.add(room.id);
      try {
        await writes.get(room.id)?.catch(() => {});
        await chatWrites.get(room.id)?.catch(() => {});
        await rm(roomDir(room), { recursive: true, force: true });
        rooms.delete(room.id);
        history.delete(room.id);
        events.emit('removed', room);
      } finally {
        deleting.delete(room.id);
      }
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
        id, passwordHash, createdAt: now, lastActiveAt: now, hostId: null, controls: 'everyone',
        movie: null, subtitles: [], playback: pausedPlayback(now),
      };
      await save(room);
      rooms.set(id, room);
      return room;
    },
    save,
    schedule(room) {
      if (!active(room)) return;
      clearTimeout(timers.get(room.id));
      const timer = setTimeout(() => {
        save(room).catch(() => console.error('Could not persist room changes'));
      }, 500);
      timer.unref();
      timers.set(room.id, timer);
    },
    async flush() {
      const pending = [...timers.keys()].map(id => save(rooms.get(id)));
      await Promise.all([...writes.values(), ...chatWrites.values(), ...pending]);
    },
  };
}
