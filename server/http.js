import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join } from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { canControl, displayName, hasFields, isRoomId, validControls } from '../shared/protocol.js';
import { checkPassword, hashPassword, roomRateLimiters } from './auth.js';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const sharedDir = fileURLToPath(new URL('../shared/', import.meta.url));

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** @param {unknown} body */
function credentials(body) {
  if (hasFields(body, ['name', 'password'])) {
    const name = displayName(body.name);
    if (name && typeof body.password === 'string') {
      const length = [...body.password].length;
      if (length >= 6 && length <= 128) return { name, password: body.password };
    }
  }
  throw new HttpError(400, 'invalid_credentials', 'Enter a name (1–24 characters) and password (6–128 characters).');
}

export function validateQuery(req, keys = []) {
  if (!hasFields(req.query, keys)) throw new HttpError(400, 'invalid_query', 'Invalid query parameters.');
}

function noBody(req, _res, next) {
  if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
    throw new HttpError(400, 'unexpected_body', 'This route does not accept a request body.');
  }
  next();
}

export function createApp(config, store, auth, uploads, media) {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        mediaSrc: ["'self'", 'blob:'],
        connectSrc: ["'self'", 'ws:', 'wss:'],
        frameAncestors: ["'none'"],
      },
    },
    strictTransportSecurity: config.publicUrl.toLowerCase().startsWith('https:'),
  }));
  const limits = { chunkBytes: config.chunkBytes, maxUploadBytes: config.maxUploadBytes };
  const limit = roomRateLimiters();
  const json = express.json({ limit: '8kb' });
  const subtitleBody = express.raw({
    type: ['application/octet-stream', 'text/vtt', 'application/x-subrip', 'text/plain'],
    limit: 2 * 1024 ** 2,
    inflate: false,
  });
  const api = express.Router();

  function requireId(req, _res, next) {
    if (!isRoomId(req.params.id)) throw new HttpError(404, 'room_not_found', 'Room not found.');
    next();
  }
  function lookup(id) {
    const room = store.rooms.get(id);
    if (!store.active(room)) throw new HttpError(404, 'room_not_found', 'Room not found.');
    return room;
  }
  function requireMember(req, res, next) {
    const member = auth.verify(req.headers.cookie, req.params.id);
    if (!member) throw new HttpError(401, 'unauthorized', 'Join the room to continue.');
    res.locals.member = member;
    res.locals.room = lookup(req.params.id);
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.route.path.endsWith('/subtitles')
      && !canControl(res.locals.room, member.memberId)) {
      throw new HttpError(403, 'host_only', 'Only the host can change the movie.');
    }
    next();
  }

  app.get('/healthz', noBody, (req, res) => {
    validateQuery(req);
    res.json({ ok: true });
  });
  const name = config.appName.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  function page(filename) {
    const html = readFileSync(join(publicDir, filename), 'utf8').replaceAll('{{APP_NAME}}', () => name);
    return (_req, res) => res.type('html').send(html);
  }
  app.get('/', page('index.html'));
  app.get('/room/:id', page('room.html'));
  app.use('/fonts', express.static(join(publicDir, 'fonts')));
  for (const asset of ['icons.svg', 'favicon.svg']) {
    app.get('/' + asset, (_req, res) => res.sendFile(asset, { root: publicDir }));
  }
  app.use('/shared', express.static(sharedDir));
  app.use('/js', express.static(join(publicDir, 'js')));
  app.use('/css', express.static(join(publicDir, 'css')));

  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.post('/rooms', limit.create, json, async (req, res) => {
    validateQuery(req);
    const { name, password } = credentials(req.body);
    const room = await store.create(await hashPassword(password));
    const { memberId, cookie } = auth.issue(room.id, name);
    room.hostId = memberId;
    await store.save(room);
    res.set('Set-Cookie', cookie).status(201).json({ roomId: room.id, memberId });
  });
  api.post('/rooms/:id/join', requireId, limit.join, json, async (req, res) => {
    validateQuery(req);
    const room = lookup(req.params.id);
    const { name, password } = credentials(req.body);
    if (!await checkPassword(password, room.passwordHash)) {
      throw new HttpError(401, 'wrong_password', 'The room password is incorrect.');
    }
    const { memberId, cookie } = auth.issue(room.id, name);
    res.set('Set-Cookie', cookie).json({ memberId });
  });
  api.get('/rooms/:id', requireId, requireMember, noBody, (req, res) => {
    validateQuery(req);
    const { id, movie, subtitles } = res.locals.room;
    res.json({ id, movie, subtitles, limits });
  });
  api.patch('/rooms/:id/settings', requireId, requireMember, json, async (req, res) => {
    validateQuery(req);
    const { room, member } = res.locals;
    if (room.hostId !== member.memberId) throw new HttpError(403, 'host_only', 'Only the host can change settings.');
    if (!validControls(req.body)) throw new HttpError(400, 'invalid_controls', 'Choose host or everyone.');
    await uploads.exclusive(room, async () => {
      const previous = room.controls;
      room.controls = req.body.controls;
      try {
        await store.save(room);
      } catch (error) {
        room.controls = previous;
        throw error;
      }
      store.events.emit('settings', room);
      res.json({ controls: room.controls, hostId: room.hostId });
    });
  });
  api.post('/rooms/:id/upload', requireId, requireMember, json, async (req, res) => {
    validateQuery(req);
    res.status(201).json(await uploads.init(res.locals.room, req.body, media.replace));
  });
  api.get('/rooms/:id/upload/:uploadId', requireId, requireMember, noBody, (req, res) => {
    validateQuery(req);
    res.json(uploads.status(res.locals.room, req.params.uploadId));
  });
  api.patch('/rooms/:id/upload/:uploadId', requireId, requireMember, async (req, res) => {
    validateQuery(req);
    const { offset, conflict } = await uploads.write(res.locals.room, req.params.uploadId, req);
    res.status(conflict ? 409 : 200).json({ offset });
  });
  api.post('/rooms/:id/upload/:uploadId/complete', requireId, requireMember, noBody, async (req, res) => {
    validateQuery(req);
    res.status(202).json(await media.complete(res.locals.room, req.params.uploadId));
  });
  api.post('/rooms/:id/movie/process', requireId, requireMember, json, async (req, res) => {
    validateQuery(req);
    res.status(202).json(await media.process(res.locals.room, req.body));
  });
  api.post('/rooms/:id/subtitles', requireId, requireMember, subtitleBody, async (req, res) => {
    validateQuery(req, ['label', 'lang']);
    res.status(201).json(await media.addSub(res.locals.room, req.query, req.body));
  });
  api.delete('/rooms/:id/movie', requireId, requireMember, noBody, async (req, res) => {
    validateQuery(req);
    await media.clear(res.locals.room);
    res.status(204).end();
  });
  api.delete('/rooms/:id', requireId, requireMember, noBody, async (req, res) => {
    validateQuery(req);
    await media.remove(res.locals.room);
    res.status(204).end();
  });

  app.get('/media/:id/poster.jpg', requireId, requireMember, noBody, (req, res) => {
    validateQuery(req);
    const room = res.locals.room;
    if (!room.movie?.hasPoster || room.movie.status !== 'ready' || room.movie.kind !== 'server') {
      throw new HttpError(404, 'poster_not_found', 'Poster unavailable.');
    }
    res.set('Cache-Control', 'private, no-store').sendFile('poster.jpg', { root: store.roomDir(room) });
  });
  app.get('/media/:id/movie.mp4', requireId, requireMember, noBody, (req, res) => {
    validateQuery(req, ['v']);
    if (typeof req.query.v !== 'string' || !/^\d+$/.test(req.query.v) || !Number.isSafeInteger(Number(req.query.v))) {
      throw new HttpError(400, 'invalid_query', 'The movie version must be an integer.');
    }
    const room = res.locals.room;
    const { movie } = room;
    if (movie?.status !== 'ready' || movie.kind !== 'server' || String(movie.version) !== req.query.v) {
      throw new HttpError(404, 'movie_not_found', 'Movie not found.');
    }
    res.set({ 'Content-Type': 'video/mp4', 'Cache-Control': 'private, max-age=3600', 'Accept-Ranges': 'bytes' });
    const path = media.moviePath(room);
    res.sendFile(basename(path), { root: dirname(path), cacheControl: false });
  });
  app.get('/media/:id/subs/:subId.vtt', requireId, requireMember, noBody, (req, res) => {
    validateQuery(req);
    const room = res.locals.room;
    const subtitle = room.subtitles.find(item => item.id === req.params.subId);
    if (!subtitle) throw new HttpError(404, 'subtitle_not_found', 'Subtitle track not found.');
    const path = media.subPath(room, subtitle.id);
    res.type('text/vtt').sendFile(basename(path), { root: dirname(path) });
  });

  app.use('/api', api);
  app.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'Not found.')));
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof HttpError) {
      return res.status(error.status).json({ error: { code: error.code, message: error.message } });
    }
    if (error.status === 413) {
      return res.status(413).json({ error: { code: 'body_too_large', message: 'Request body is too large.' } });
    }
    if (error.status === 400) {
      return res.status(400).json({ error: { code: 'invalid_request', message: 'Malformed request.' } });
    }
    if (error.status === 416) {
      return res.status(416).json({ error: { code: 'range_not_satisfiable', message: 'The requested byte range is outside this file.' } });
    }
    if (error.status === 404) {
      return res.status(404).json({ error: { code: 'not_found', message: 'Not found.' } });
    }
    if (error.status === 415) {
      return res.status(415).json({ error: { code: 'invalid_content_type', message: 'Unsupported content type or encoding.' } });
    }
    res.status(500).json({ error: { code: 'server_error', message: 'An internal server error occurred.' } });
  });
  return app;
}
