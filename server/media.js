import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hasFields } from '../shared/protocol.js';
import { classify, encoderInfo, encodeArgs, lowerPriority } from './codec.js';
import { HttpError } from './http.js';
import { pausedPlayback } from './store.js';

const textCodecs = new Set(['subrip', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
const imageCodecs = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle']);
const inputFormats = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,avi'];

export function runMediaProcess(binary, args, { timeout, signal, capture = false, progress, stallMs }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let diagnostic = '';
    let incomplete = '';
    let failure;
    const kill = error => {
      failure ??= error;
      child.kill('SIGKILL');
    };
    const abort = () => kill(signal.reason);
    if (stallMs) lowerPriority(child.pid);
    let latest = 0;
    const timer = setTimeout(() => kill(new Error('Media processing timed out.')), stallMs ?? timeout);
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', data => { diagnostic = (diagnostic + data).slice(-4096); });
    child.stdout.on('data', data => {
      if (capture) {
        output += data;
        if (output.length > 4 * 1024 ** 2) kill(new Error('Media metadata is too large.'));
      }
      if (progress) {
        const lines = (incomplete + data).split('\n');
        incomplete = lines.pop().slice(-128);
        for (const line of lines) {
          const match = /^out_time_us=(\d+)\s*$/.exec(line);
          if (match && Number(match[1]) > latest) {
            latest = Number(match[1]);
            if (stallMs) timer.refresh();
            progress(latest);
          }
        }
      }
    });
    child.once('error', error => { failure ??= error; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (code === 0) resolve(output);
      else reject(new Error(diagnostic.trim().split(/\r?\n/).slice(-5).join('\n').slice(-500)
        || 'The media tool could not read this file.'));
    });
  });
}

function subtitleContent(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new HttpError(400, 'invalid_subtitle', 'Choose an SRT or WebVTT file.');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/\r\n?/g, '\n');
  } catch {
    throw new HttpError(400, 'invalid_subtitle', 'The subtitle file must use UTF-8.');
  }
  if (text.includes('\0')) throw new HttpError(400, 'invalid_subtitle', 'The subtitle file contains invalid text.');
  if (/^WEBVTT(?:[ \t][^\n]*)?(?:\n|$)/.test(text)) return text;

  const timing = /^(\d{2,}:\d{2}:\d{2}),(\d{3})[ \t]+-->[ \t]+(\d{2,}:\d{2}:\d{2}),(\d{3})(?:[ \t].*)?$/;
  const cues = [];
  for (const block of text.trim().split(/\n[ \t]*\n/)) {
    const lines = block.split('\n');
    if (/^\d+$/.test(lines[0].trim())) lines.shift();
    const match = timing.exec(lines.shift()?.trim());
    if (!match || !lines.length) throw new HttpError(400, 'invalid_subtitle', 'Invalid SRT subtitle cue.');
    cues.push(`${match[1]}.${match[2]} --> ${match[3]}.${match[4]}\n${lines.join('\n')}`);
  }
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

export function createMedia(config, store, uploads) {
  const jobs = new Map();
  const queue = [];
  let draining = false;
  let stopping = false;
  const moviePath = room => join(store.roomDir(room), 'movie.mp4');
  const subsDir = room => join(store.roomDir(room), 'subs');
  const subPath = (room, subId) => join(subsDir(room), `${subId}.vtt`);
  const notify = (room, immediate = true) => store.events.emit('movie', room, immediate);

  async function probe(path, signal) {
    const data = JSON.parse(await runMediaProcess(config.ffprobe, [
      '-v', 'error', ...inputFormats, '-print_format', 'json', '-show_format', '-show_streams', path,
    ], { timeout: 60_000, signal, capture: true }));
    const video = data.streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
    const duration = Number(data.format.duration);
    if (!video) throw new Error('No playable video stream was found.');
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('The file has no valid video duration.');
    return { video, duration, streams: data.streams, audio: data.streams.filter(s => s.codec_type === 'audio') };
  }

  async function processMovie(room, signal) {
    const source = uploads.part(room);
    const output = moviePath(room);
    const temporary = `${output}.tmp`;
    const name = room.movie.originalName;
    try {
      const { video, audio, duration, streams } = await probe(source, signal);
      signal.throwIfAborted();
      const codec = classify(video);
      const hdr = ['smpte2084', 'arib-std-b67'].includes(video.color_transfer);
      const options = ['hevc','vp9','av1'].includes(codec) ? ['copy','transcode'] : ['transcode'];
      const info = codec === 'h264_8bit' ? null : await encoderInfo(config, runMediaProcess, signal);
      const mode = room.upload.videoMode;
      const index = room.upload.audioIndex;
      const preferred = audio.find(stream => stream.disposition?.default) ?? audio[0];
      if ((audio.length > 1 && index === undefined) || (info && !options.includes(mode))) {
        room.movie = {
          kind: 'server', status: 'awaiting_choice', version: room.movie.version, originalName: name,
          sizeBytes: room.upload.sizeBytes, durationSec: duration,
          ...(info && { videoChoice: { class: codec, hdr, options, toneMap: info.zscale } }),
          audioChoices: [preferred, ...audio.filter(stream => stream !== preferred)].filter(Boolean).map(stream => ({
            index: stream.index, language: stream.tags?.language ?? '', title: stream.tags?.title ?? '',
            codec: stream.codec_name, channels: stream.channels ?? 0,
          })),
        };
        await store.save(room);
        if (!signal.aborted) notify(room);
        return;
      }

      const selected = index === undefined ? preferred : audio.find(stream => stream.index === index);
      if (index !== undefined && !selected) throw new Error('The selected audio track is missing.');
      const timeout = Math.min(2_147_483_647, Math.max(1, Math.ceil(duration * 4000)));
      const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...inputFormats, '-i', source,
        '-map', `0:${video.index}`];
      const convert = mode === 'transcode';
      const encode = encoder => convert ? encodeArgs({ ...info, encoder }, hdr, config.transcodePreset)
        : ['-c:v', 'copy', ...(codec === 'hevc' ? ['-tag:v','hvc1'] : [])];
      if (selected) {
        args.push('-map', `0:${selected.index}`);
        if (selected.codec_name === 'aac') args.push('-c:a', 'copy');
        else args.push('-c:a', 'aac', '-b:a', '192k', '-ac', String(Math.min(selected.channels || config.audioChannels, config.audioChannels)));
      } else args.push('-an');
      args.push('-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
        '-movflags', '+faststart', '-f', 'mp4', '-progress', 'pipe:1', temporary);
      const run = encoder => runMediaProcess(config.ffmpeg, [...args.slice(0, -1), ...encode(encoder), temporary], {
        timeout, signal, stallMs: convert ? 600000 : undefined,
        progress(us) {
          if (signal.aborted) return;
          room.movie.progress = Math.min(1, us / (duration * 1e6));
          notify(room, false);
        },
      });

      try {
        await run(info?.encoder);
      } catch (error) {
        if (signal.aborted || !convert || info.encoder === 'libx264' || error.message.includes('timed out')) throw error;
        await run('libx264');
      }
      const result = await probe(temporary, signal);
      const poster = join(store.roomDir(room), 'poster.jpg');
      let hasPoster = false;
      try {
        await runMediaProcess(config.ffmpeg, [
          '-nostdin', '-v', 'error', '-y', '-ss', String(result.duration / 10), '-i', temporary,
          '-frames:v', '1', '-vf', "scale='min(1280,iw)':-2", '-q:v', '3', poster,
        ], { timeout, signal });
        hasPoster = (await stat(poster)).size > 0;
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn('Could not extract the movie poster');
      }
      const { size: sizeBytes } = await stat(temporary);
      const subtitles = [];
      const textStreams = streams.filter(stream => stream.codec_type === 'subtitle' && textCodecs.has(stream.codec_name));
      if (textStreams.length) await mkdir(subsDir(room), { recursive: true });
      for (const stream of textStreams.slice(0, 8)) {
        signal.throwIfAborted();
        const id = randomBytes(16).toString('hex');
        const path = subPath(room, id);
        try {
          await runMediaProcess(config.ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...inputFormats, '-i', source,
            '-map', `0:${stream.index}`, '-c:s', 'webvtt', path], { signal, timeout });
          const lang = stream.tags?.language ?? '';
          subtitles.push({ id, label: stream.tags?.title || lang.toUpperCase() || `Track ${subtitles.length + 1}`, lang });
        } catch (error) {
          if (signal.aborted) throw error;
          await rm(path, { force: true });
          if (config.logLevel !== 'error') console.warn('Could not extract a subtitle track');
        }
      }
      signal.throwIfAborted();
      await rename(temporary, output);
      signal.throwIfAborted();
      room.movieVersion = (room.movieVersion ?? room.movie.version ?? 0) + 1;
      room.movie = {
        kind: 'server', status: 'ready', version: room.movieVersion, originalName: name,
        sizeBytes, durationSec: result.duration, bitrateKbps: sizeBytes * 8 / result.duration / 1000,
        width: result.video.width, height: result.video.height, videoCodec: result.video.codec_name,
        audioCodec: result.audio[0]?.codec_name ?? null, hasPoster,
      };
      room.subtitles = subtitles;
      room.playback = pausedPlayback(Date.now(), room.playback.version + 1);
      await store.save(room);
      await rm(source, { force: true }).catch(() => {
        if (config.logLevel !== 'error') console.warn('Could not remove the processed source');
      });
      if (signal.aborted) return;
      notify(room);
      try {
        if (streams.some(stream => imageCodecs.has(stream.codec_name))) {
          await store.system(room, 'Image-based subtitle tracks were skipped.');
        }
        await store.system(room, `Movie ready: ${name}`);
      } catch {
        console.error('Could not write the movie notification');
      }
    } catch (error) {
      if (signal.aborted) return;
      await rm(source, { force: true });
      await clearMovieFiles(room);
      const message = error.message.replaceAll(source, 'source file').replaceAll(temporary, 'output file');
      room.movie = {
        kind: 'server', status: 'failed', version: room.movie.version, originalName: name,
        sizeBytes: room.upload.sizeBytes, error: message,
      };
      room.subtitles = [];
      await store.save(room);
      if (!signal.aborted) notify(room);
    }
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length) {
        const job = queue.shift();
        job.running = true;
        try {
          await processMovie(job.room, job.controller.signal);
        } catch {
          console.error('Could not persist the media job result');
        } finally {
          jobs.delete(job.room.id);
          job.resolve();
        }
      }
    } finally {
      draining = false;
    }
  }

  function enqueue(room) {
    const job = { room, controller: new AbortController(), running: false };
    job.done = new Promise(resolve => { job.resolve = resolve; });
    jobs.set(room.id, job);
    queue.push(job);
    setImmediate(drain);
  }

  async function cancel(room) {
    const job = jobs.get(room.id);
    if (!job) return;
    job.controller.abort();
    if (job.running) await job.done;
    else {
      queue.splice(queue.indexOf(job), 1);
      jobs.delete(room.id);
      job.resolve();
    }
  }

  async function clearMovieFiles(room) {
    const output = moviePath(room);
    await Promise.all([
      rm(output, { force: true }), rm(`${output}.tmp`, { force: true }),
      rm(join(store.roomDir(room), 'poster.jpg'), { force: true }),
      rm(subsDir(room), { recursive: true, force: true }),
    ]);
  }

  async function replace(room) {
    await cancel(room);
    await clearMovieFiles(room);
  }

  async function queueProcessing(room) {
    if (stopping) throw new HttpError(503, 'shutting_down', 'The server is shutting down.');
    const previous = room.movie;
    room.movie = { ...previous, status: 'processing', progress: 0 };
    delete room.movie.uploadedBytes;
    delete room.movie.audioChoices;
    try {
      await store.save(room);
    } catch (error) {
      room.movie = previous;
      throw error;
    }
    notify(room);
    enqueue(room);
    return { status: 'processing' };
  }

  function remove(room, lastActive = Infinity) {
    return uploads.exclusive(room, async () => {
      if (!store.active(room) || room.lastActiveAt > lastActive) return;
      await cancel(room);
      if (room.lastActiveAt <= lastActive) await store.remove(room);
    });
  }

  return {
    moviePath, subPath, replace,
    restore() {
      for (const room of store.rooms.values()) {
        if (room.movie?.status === 'processing' && room.upload) enqueue(room);
      }
    },
    async stop() {
      stopping = true;
      await Promise.all([...jobs.values()].map(job => cancel(job.room)));
    },
    isProcessing: room => jobs.has(room.id),
    complete(room, id) {
      return uploads.exclusive(room, async () => {
        await uploads.seal(room, id);
        if (room.movie.status !== 'uploading') return { status: room.movie.status };
        return queueProcessing(room);
      });
    },
    process(room, body) {
      return uploads.exclusive(room, async () => {
        if (room.movie?.status !== 'awaiting_choice') {
          throw new HttpError(409, 'not_awaiting_choice', 'The movie is not waiting for a selection.');
        }
        const { audioChoices, videoChoice } = room.movie;
        const keys = videoChoice ? ['videoMode'] : [];
        if (audioChoices.length > 1 || body?.audioIndex !== undefined) keys.push('audioIndex');
        if (!hasFields(body, keys) || (videoChoice && !videoChoice.options.includes(body.videoMode))) {
          throw new HttpError(400, 'invalid_choice', 'Choose an available format.');
        }
        if (keys.includes('audioIndex') && !audioChoices.some(choice => choice.index === body.audioIndex)) {
          throw new HttpError(400, 'invalid_audio', 'Choose an audio track from the list.');
        }
        await cancel(room);
        room.upload.audioIndex = body.audioIndex;
        room.upload.videoMode = body.videoMode;
        return queueProcessing(room);
      });
    },
    addSub(room, query, body) {
      const { label, lang } = query;
      if (typeof label !== 'string' || !label.trim() || [...label].length > 80 || /\p{Cc}/u.test(label)
        || typeof lang !== 'string' || !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(lang)) {
        throw new HttpError(400, 'invalid_subtitle', 'Enter a subtitle label and a language tag such as en.');
      }
      const content = subtitleContent(body);
      return uploads.exclusive(room, async () => {
        if (room.movie?.status !== 'ready') throw new HttpError(409, 'no_movie', 'Load a movie first.');
        if (room.subtitles.length >= 8) throw new HttpError(409, 'subtitle_limit', 'The movie already has eight subtitle tracks.');
        const subtitle = { id: randomBytes(16).toString('hex'), label: label.trim(), lang };
        await mkdir(subsDir(room), { recursive: true });
        await writeFile(subPath(room, subtitle.id), content, { flag: 'wx', mode: 0o600 });
        room.subtitles.push(subtitle);
        await store.save(room);
        notify(room);
        return subtitle;
      });
    },
    setLocal(room, { name, sizeBytes, durationSec }) {
      return uploads.exclusive(room, async () => {
        await replace(room);
        if (room.upload) await rm(uploads.part(room), { force: true });
        delete room.upload;
        room.movieVersion = (room.movieVersion ?? room.movie?.version ?? 0) + 1;
        room.movie = {
          kind: 'local', status: 'ready', version: room.movieVersion, originalName: name, sizeBytes, durationSec,
        };
        room.subtitles = [];
        room.lastActiveAt = Date.now();
        room.playback = pausedPlayback(room.lastActiveAt, room.playback.version + 1);
        await store.save(room);
        notify(room);
      });
    },
    clear(room) {
      return uploads.exclusive(room, async () => {
        await replace(room);
        if (room.upload) await rm(uploads.part(room), { force: true });
        delete room.upload;
        room.movie = null;
        room.subtitles = [];
        room.playback = pausedPlayback(Date.now(), room.playback.version + 1);
        await store.save(room);
        notify(room);
      });
    },
    remove,
    async expireRooms(now = Date.now()) {
      const cutoff = now - config.roomTtlMs;
      for (const room of store.rooms.values()) {
        if (room.lastActiveAt > cutoff || jobs.has(room.id)) continue;
        try {
          await remove(room, cutoff);
        } catch (error) {
          if (error.code !== 'room_busy' && error.code !== 'shutting_down') throw error;
        }
      }
    },
  };
}
