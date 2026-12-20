import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { json } from './http.js';
import { temporaryData } from './server.js';

const exec = promisify(execFile);

export async function fixture(t, kind = 'aac') {
  const dir = await temporaryData(t);
  const mkv = ['ac3', 'dual', 'srt'].includes(kind);
  const path = join(dir, `source.${mkv ? 'mkv' : 'mp4'}`);
  const input = ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440'];
  const options = ['-map', '0:v', '-map', '1:a'];
  if (kind === 'dual') {
    input.push('-f', 'lavfi', '-i', 'sine=frequency=880');
    options.push('-map', '2:a', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=spa');
  }
  if (kind === 'srt') {
    const subs = join(dir, 'sample.srt');
    await writeFile(subs, '1\n00:00:01,000 --> 00:00:04,000\nHello there.\n');
    input.push('-f', 'srt', '-i', subs);
    options.push('-map', '2:s', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng');
  }
  if (['hevc','hdr'].includes(kind)) options.push('-c:v', 'libx265', '-x265-params', 'pools=2:frame-threads=2');
  else options.push('-c:v', 'libx264');
  if (kind === 'hdr') options[options.length - 1] += ':transfer=16:colormatrix=9:colorprim=9';
  if (kind === 'large') {
    options.push('-b:v', '20M', '-minrate', '20M', '-maxrate', '20M', '-bufsize', '20M',
      '-x264-params', 'nal-hrd=cbr:filler=1');
  }
  const pixelFormat = kind === '10bit' ? 'yuv420p10le' : 'yuv420p';
  await exec(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-filter_threads', '2', '-y',
    ...input, ...options, '-threads:v', '2', '-preset', 'ultrafast', '-pix_fmt', pixelFormat,
    '-c:a', kind === 'ac3' ? 'ac3' : 'aac', '-t', ['hevc','hdr','10bit'].includes(kind) ? '4' : '30',
    ...(mkv ? [] : ['-movflags', '-faststart']), path,
  ], { timeout: 90_000 });
  return path;
}

export async function probe(path) {
  const { stdout } = await exec(process.env.FFPROBE_PATH || 'ffprobe', [
    '-v', 'error', '-show_streams', '-count_frames', '-print_format', 'json', path,
  ]);
  return JSON.parse(stdout).streams;
}

export async function streamDigest(path, index) {
  const { stdout } = await exec(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-nostdin', '-v', 'error', '-i', path, '-map', `0:${index}`, '-c', 'copy',
    '-f', 'hash', '-hash', 'sha256', '-',
  ]);
  return stdout.trim();
}

export async function uploadFixture(url, roomId, cookie, path) {
  const endpoint = `${url}/api/rooms/${roomId}/upload`;
  const bytes = await readFile(path);
  const options = json({ filename: path.split(/[\\/]/).at(-1), sizeBytes: bytes.length });
  options.headers.cookie = cookie;
  const created = await fetch(endpoint, options);
  assert.equal(created.status, 201);
  const { uploadId, chunkBytes } = await created.json();
  const target = `${endpoint}/${uploadId}`;
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    const result = await fetch(target, {
      method: 'PATCH', headers: {
        cookie, 'Content-Type': 'application/octet-stream', 'Upload-Offset': String(offset),
      },
      body: bytes.subarray(offset, offset + chunkBytes),
    });
    assert.equal(result.status, 200);
    await result.json();
  }
  const completed = await fetch(`${target}/complete`, { method: 'POST', headers: { cookie } });
  assert.equal(completed.status, 202);
  assert.equal((await completed.json()).status, 'processing');
}

export async function waitForMovie(url, roomId, cookie, status) {
  const deadline = Date.now() + 20_000;
  let details;
  do {
    const result = await fetch(`${url}/api/rooms/${roomId}`, { headers: { cookie } });
    assert.equal(result.status, 200);
    details = await result.json();
    if (details.movie?.status === status) return details;
    if (details.movie?.status === 'failed') break;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail(`Expected ${status}, received ${JSON.stringify(details?.movie)}`);
}
