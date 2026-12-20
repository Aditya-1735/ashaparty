import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRoom, json } from '../helpers/http.js';
import { fixture, probe, streamDigest, uploadFixture, waitForMovie } from '../helpers/media.js';
import { testServer } from '../helpers/server.js';

async function load(t, kind) {
  const { url, config } = await testServer(t);
  const { roomId, cookie } = await createRoom(url);
  const path = await fixture(t, kind);
  await uploadFixture(url, roomId, cookie, path);
  const api = `${url}/api/rooms/${roomId}`;
  const moviePath = join(config.dataDir, 'rooms', roomId, 'movie.mp4');
  return { url, roomId, cookie, api, path, moviePath, wait: status => waitForMovie(url, roomId, cookie, status) };
}

test('AAC MP4 is remuxed with fast start and authenticated byte ranges', async t => {
  const { url, roomId, cookie, path, moviePath, wait } = await load(t, 'aac');
  const { movie } = await wait('ready');
  const original = await readFile(path);
  assert.notEqual(original.toString('ascii', original.readUInt32BE(0) + 4, original.readUInt32BE(0) + 8), 'moov');
  const bytes = await readFile(moviePath);
  assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
  const second = bytes.readUInt32BE(0);
  assert.equal(bytes.toString('ascii', second + 4, second + 8), 'moov');
  const video = `${url}/media/${roomId}/movie.mp4?v=${movie.version}`;
  const ranged = await fetch(video, { headers: { cookie, Range: 'bytes=0-99' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes 0-99/${bytes.length}`);
  assert.equal(ranged.headers.get('cache-control'), 'private, max-age=3600');
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), bytes.subarray(0, 100));
  const outside = await fetch(video, { headers: { cookie, Range: `bytes=${bytes.length}-` } });
  assert.equal(outside.status, 416);
  assert.equal((await fetch(video)).status, 401);
  const poster = `${url}/media/${roomId}/poster.jpg`;
  assert.equal(movie.hasPoster, true);
  assert.equal((await fetch(poster)).status, 401);
  const image = await fetch(poster, { headers: { cookie } });
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  const file = join(moviePath, '..', 'poster.jpg');
  const [frame] = await probe(file);
  assert.ok(frame.width <= 1280 && frame.codec_name === 'mjpeg');
  assert.ok((await fetch(`${url}/api/rooms/${roomId}/movie`, { method: 'DELETE', headers: { cookie } })).ok);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('AC-3 is converted to AAC while preserving the number of video frames', async t => {
  const { path, moviePath, wait } = await load(t, 'ac3');
  const { movie } = await wait('ready');
  const [before] = await probe(path);
  const [after] = await probe(moviePath);
  assert.equal(movie.audioCodec, 'aac');
  assert.equal(after.nb_read_frames, before.nb_read_frames);
});

test('multiple audio tracks wait for a valid choice and use that stream', async t => {
  const { api, cookie, path, moviePath, wait } = await load(t, 'dual');
  const { movie } = await wait('awaiting_choice');
  assert.equal(movie.audioChoices.length, 2);
  const audioIndex = movie.audioChoices.find(choice => choice.language === 'spa').index;
  const choice = json({ audioIndex });
  choice.headers.cookie = cookie;
  const response = await fetch(`${api}/movie/process`, choice);
  assert.equal(response.status, 202);
  await wait('ready');
  const streams = await probe(moviePath);
  const audio = streams.filter(stream => stream.codec_type === 'audio');
  assert.equal(audio.length, 1);
  assert.equal(await streamDigest(moviePath, audio[0].index), await streamDigest(path, audioIndex));
});

for (const kind of ['hevc', '10bit']) {
  test(`${kind} is rejected with the local conversion command`, async t => {
    const { wait } = await load(t, kind);
    const { movie } = await wait('failed');
    assert.match(movie.error, /cannot be played in a browser as it is/);
    assert.match(movie.error, /ffmpeg -i INPUT -c:v libx264 -crf 18 -preset slow -pix_fmt yuv420p -c:a aac -b:a 192k -movflags \+faststart OUTPUT\.mp4/);
  });
}

test('embedded and uploaded SRT tracks are served as WebVTT', async t => {
  const { url, api, roomId, cookie, wait } = await load(t, 'srt');
  const { subtitles } = await wait('ready');
  assert.equal(subtitles.length, 1);
  const prefix = `${url}/media/${roomId}/subs`;
  const extracted = await fetch(`${prefix}/${subtitles[0].id}.vtt`, { headers: { cookie } });
  assert.match(extracted.headers.get('content-type'), /^text\/vtt/);
  assert.match(await extracted.text(), /^WEBVTT[\s\S]*Hello there/);
  const added = await fetch(`${api}/subtitles?label=English&lang=en`, {
    method: 'POST', headers: { cookie, 'Content-Type': 'application/octet-stream' },
    body: '1\r\n00:00:01,000 --> 00:00:02,500\r\nHello!\r\n',
  });
  assert.equal(added.status, 201);
  const uploaded = await fetch(`${prefix}/${(await added.json()).id}.vtt`, { headers: { cookie } });
  assert.match(await uploaded.text(), /^WEBVTT\n\n00:00:01\.000 --> 00:00:02\.500\nHello!/);
});
