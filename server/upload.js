import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat, statfs, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { hasFields, isRoomId } from '../shared/protocol.js';
import { HttpError } from './http.js';
import { pausedPlayback } from './store.js';

const maxChunk = 32 * 1024 ** 2;
const staleAfter = 86400_000;
const idPattern = /^[a-f0-9]{32}$/;

function uploadRecord(room, id) {
  if (!idPattern.test(id) || room.upload?.id !== id) {
    throw new HttpError(404, 'upload_not_found', 'Upload not found.');
  }
  return room.upload;
}

function headerInteger(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function inspect(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

export function createUploads(config, store) {
  const locked = new Set();
  const pending = new Set();
  let stopping = false;
  const dir = room => join(store.roomDir(room), 'uploads');
  const part = (room, upload = room.upload) => join(dir(room), `${upload.id}.part`);

  async function exclusive(room, action) {
    if (stopping) throw new HttpError(503, 'shutting_down', 'The server is shutting down.');
    if (locked.has(room.id)) throw new HttpError(409, 'room_busy', 'A movie change is already in progress.');
    locked.add(room.id);
    const operation = Promise.resolve().then(action);
    pending.add(operation);
    try {
      return await operation;
    } finally {
      pending.delete(operation);
      locked.delete(room.id);
    }
  }

  return {
    part,
    exclusive,
    async stop() {
      stopping = true;
      await Promise.allSettled([...pending]);
    },
    async init(room, body, replace) {
      if (!hasFields(body, ['filename', 'sizeBytes']) || typeof body.filename !== 'string'
        || !Number.isSafeInteger(body.sizeBytes)) {
        throw new HttpError(400, 'invalid_upload', 'Supply a file name and an integer file size.');
      }
      const filename = body.filename.replace(/\p{Cc}/gu, '').trim();
      if (!filename || [...filename].length > 255 || body.sizeBytes < 0) {
        throw new HttpError(400, 'invalid_upload', 'Invalid file name or size.');
      }
      if (body.sizeBytes === 0 || body.sizeBytes > config.maxUploadBytes) {
        throw new HttpError(413, 'upload_size', 'The movie is empty or exceeds the upload size limit.');
      }

      return exclusive(room, async () => {
        const disk = await statfs(config.dataDir, { bigint: true });
        if (disk.bavail * disk.bsize * 10n < BigInt(body.sizeBytes) * 22n) {
          throw new HttpError(507, 'insufficient_storage', 'There is not enough free disk space for this movie.');
        }
        const previous = {
          upload: room.upload, movie: room.movie, subtitles: room.subtitles,
          lastActiveAt: room.lastActiveAt, playback: room.playback,
        };
        const upload = { id: randomBytes(16).toString('hex'), offset: 0, sizeBytes: body.sizeBytes };
        await mkdir(dir(room), { recursive: true });
        await writeFile(part(room, upload), '', { flag: 'wx', mode: 0o600 });
        try {
          await replace?.(room);
          room.upload = upload;
          room.movie = {
            kind: 'server', status: 'uploading', version: room.movieVersion ?? previous.movie?.version ?? 0,
            originalName: filename, sizeBytes: upload.sizeBytes, uploadedBytes: 0,
          };
          room.subtitles = [];
          room.lastActiveAt = Date.now();
          room.playback = pausedPlayback(room.lastActiveAt, room.playback.version + 1);
          await store.save(room);
        } catch (error) {
          Object.assign(room, previous);
          await rm(part(room, upload), { force: true });
          throw error;
        }
        if (previous.upload) await rm(part(room, previous.upload), { force: true });
        store.events.emit('movie', room, true);
        return { uploadId: upload.id, offset: upload.offset, chunkBytes: config.chunkBytes };
      });
    },
    status(room, id) {
      const { offset, sizeBytes } = uploadRecord(room, id);
      return { offset, sizeBytes };
    },
    async seal(room, id) {
      const upload = uploadRecord(room, id);
      if (upload.offset !== upload.sizeBytes) {
        throw new HttpError(409, 'incomplete_upload', 'The upload is missing bytes.');
      }
      if (room.movie.status === 'uploading') await truncate(part(room, upload), upload.sizeBytes);
      return upload;
    },
    async write(room, id, req) {
      const upload = uploadRecord(room, id);
      if (room.movie.status !== 'uploading') {
        throw new HttpError(409, 'upload_finished', 'The upload is already complete.');
      }
      const offset = headerInteger(req.headers['upload-offset']);
      const length = headerInteger(req.headers['content-length']);
      if (offset === null) throw new HttpError(400, 'invalid_offset', 'Upload-Offset must be a nonnegative integer.');
      if (req.headers['content-type']?.toLowerCase() !== 'application/octet-stream') {
        throw new HttpError(415, 'invalid_content_type', 'The chunk must be application/octet-stream.');
      }
      if (length === null) throw new HttpError(411, 'length_required', 'Content-Length is required.');
      if (offset !== upload.offset || locked.has(room.id)) return { conflict: true, offset: upload.offset };
      if (length === 0 || length > maxChunk || length > upload.sizeBytes - offset) {
        throw new HttpError(413, 'chunk_size', 'The chunk is empty, exceeds 32 MiB, or exceeds the remaining file size.');
      }

      return exclusive(room, async () => {
        let received = 0;
        const count = new Transform({
          transform(chunk, _encoding, callback) {
            received += chunk.length;
            if (received > length) callback(new Error('Chunk exceeded Content-Length'));
            else callback(null, chunk);
          },
        });
        await pipeline(req, count, createWriteStream(part(room, upload), { flags: 'r+', start: offset }));
        if (received !== length) throw new HttpError(400, 'incomplete_chunk', 'The chunk ended before Content-Length.');

        const previousActivity = room.lastActiveAt;
        upload.offset = offset + length;
        room.movie.uploadedBytes = upload.offset;
        room.lastActiveAt = Date.now();
        try {
          await store.save(room);
        } catch (error) {
          upload.offset = offset;
          room.movie.uploadedBytes = offset;
          room.lastActiveAt = previousActivity;
          throw error;
        }
        store.events.emit('movie', room, false);
        return { offset: upload.offset };
      });
    },
    async cleanup(now = Date.now(), isProcessing = () => false) {
      const root = join(config.dataDir, 'rooms');
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isRoomId(entry.name) || locked.has(entry.name)) continue;
        const room = store.rooms.get(entry.name);
        if (room && isProcessing(room)) continue;
        const uploadDir = dir({ id: entry.name });
        const files = await readdir(uploadDir, { withFileTypes: true }).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return [];
        });
        for (const file of files) {
          if (!file.isFile() || !/^[a-f0-9]{32}\.part$/.test(file.name)) continue;
          if (locked.has(entry.name)) break;
          locked.add(entry.name);
          try {
            const path = join(uploadDir, file.name);
            const info = await inspect(path);
            if (!info || (room && now - info.mtimeMs < staleAfter)) continue;
            if (room?.upload && part(room) === path
              && ['uploading', 'awaiting_choice', 'processing'].includes(room.movie?.status)) {
              delete room.upload;
              room.movie = { ...room.movie, status: 'failed', error: 'Upload expired after 24 hours of inactivity.' };
              delete room.movie.uploadedBytes;
              await store.save(room);
              store.events.emit('movie', room, true);
            }
            await rm(path, { force: true });
          } finally {
            locked.delete(entry.name);
          }
        }
      }
    },
  };
}
