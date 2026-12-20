import { canControl, events, isRoomId } from '/shared/protocol.js';
import { postJson, request, roomForm, showMessage } from './api.js';
import { createChat } from './chat.js';
import { createClock } from './clock.js';
import { createControls } from './controls.js';
import { createLocalCopy } from './localcopy.js';
import { createPlayer } from './player.js';
import { stage } from './stage.js';
import { capabilities } from './caps.js';
import { clearUpload, uploadFile } from './upload.js';

const id = location.pathname.split('/')[2]?.toUpperCase();
const api = `/api/rooms/${id}`;
const node = id => document.getElementById(id);
const joinForm = node('join');
const debug = new URLSearchParams(location.search).get('debug') === '1';
const video = node('video');
const toast = createControls(video);
const moviePanel = node('movie-panel');
const movieProgress = node('movie-progress');
const audioForm = node('audio-form');
const subtitleForm = node('subtitle-form');
const movieInput = node('movie-file');
const alert = message => showMessage(node('action-error'), message);

let socket;
let player;
let chat;
let local;
let limits;
let movie;
let members = [];
let currentPlayback;
let currentTracks = '';
let currentSubtitles = [];
let lastFile;
let uploading = false;
let diagnostics = debug;
let viewerId;
let settings = { controls: 'everyone', hostId: null };

function permissions() {
  const locked = !canControl(settings, viewerId);
  node('lock-label').hidden = !viewerId || viewerId !== settings.hostId;
  node('host-lock').checked = settings.controls === 'host';
  node('locked').hidden = !locked;
  node('upload-movie').disabled = locked || uploading;
  for (const button of [node('set-local'), node('retry-upload'), node('remove-movie'), audioForm.querySelector('button')]) {
    button.disabled = locked;
  }
  node('play-toggle').disabled = locked;
  node('start-count').disabled = locked;
  node('seek').disabled = locked;
}

node('host-lock').addEventListener('change', async event => {
  const controls = event.target.checked ? 'host' : 'everyone';
  event.target.disabled = true;
  try {
    settings = await request(`${api}/settings`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ controls }),
    });
  } catch (error) {
    alert(error.message);
  } finally {
    event.target.disabled = false;
    permissions();
  }
});

function confirmChange(action, remove = false) {
  if (!movie) return action();
  const dialog = node('confirm-change');
  dialog.returnValue = '';
  node('confirm-title').textContent = remove ? 'Remove the movie and subtitles for everyone?' : 'Replace the movie for everyone?';
  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'confirm' && canControl(settings, viewerId)) action();
  }, { once: true });
  dialog.showModal();
}

if (debug) window.__wt = { drift: [], authState: null, rttMs: 0 };

function updateHold() {
  const names = members.filter(member => member.buffering).map(member => member.name);
  showMessage(node('buffering'), currentPlayback?.hold ? `Waiting for ${names.join(', ') || 'the other viewers'}…` : '');
}

function updateMembers(nextMembers) {
  members = nextMembers;
  node('members').replaceChildren(...members.map(member => {
    const item = document.createElement('li');
    const loading = member.buffering ? ' · loading' : '';
    const missing = movie?.kind === 'local' && !member.hasFile ? ' · no file' : '';
    const avatar = document.createElement('span');
    const hash = [...member.memberId].reduce((n, c) => (31 * n + c.charCodeAt(0)) >>> 0, 0);
    avatar.className = 'avatar hue-' + hash % 6;
    avatar.classList.toggle('loading', member.buffering);
    avatar.classList.toggle('missing', Boolean(missing));
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = member.name.split(/\s+/).slice(0, 2).map(part => [...part][0]).join('').toUpperCase();
    const latency = document.createElement('span');
    const quality = member.rttMs < 80 ? 'Good' : member.rttMs < 200 ? 'Fair' : 'Poor';
    latency.className = 'latency ' + quality;
    latency.textContent = quality + ' · ' + member.rttMs + ' ms';
    const name = document.createElement('span');
    name.textContent = member.name + loading + missing;
    item.append(avatar, name, latency);
    if (member.memberId === settings.hostId) {
      const badge = document.createElement('span');
      badge.className = 'host';
      badge.title = 'Host';
      badge.setAttribute('role', 'img');
      badge.setAttribute('aria-label', 'Host');
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const use = document.createElementNS(svg.namespaceURI, 'use');
      use.setAttribute('href', '/icons.svg#crown');
      svg.append(use);
      badge.append(svg);
      name.append(badge);
    }
    return item;
  }));
  const codec = movie?.videoChoice?.class ?? movie?.videoCodec;
  const unsupported = m => m.caps?.[codec] === false;
  if (movie?.videoChoice) {
    node('support').replaceChildren(...members.map(m => {
      const line = document.createElement('div');
      const state = m.caps?.[codec];
      line.textContent = (viewerId === m.memberId ? 'You' : m.name) + ': '
        + (state == null ? 'unknown' : state ? 'supported' : 'not supported');
      return line;
    }));
  }
  const warning = movie?.videoChoice && members.some(unsupported)
    ? 'At least one viewer reports no support for this format. Choose H.264 for compatibility.'
    : movie?.status === 'ready' && members.some(m => viewerId === m.memberId && unsupported(m))
      ? 'Your browser reports no support for this video. Ask the host for H.264.' : '';
  showMessage(node('codec-warning'), warning);
  updateHold();
}

function showTracks(subtitles) {
  const signature = subtitles.map(subtitle => subtitle.id).join(',');
  if (signature === currentTracks) return;
  currentTracks = signature;
  for (const track of video.querySelectorAll('track')) track.remove();
  for (const subtitle of subtitles) {
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = subtitle.label;
    track.srclang = subtitle.lang || 'und';
    track.src = `/media/${id}/subs/${subtitle.id}.vtt`;
    video.append(track);
  }
}

function showMovie(nextMovie, subtitles) {
  movie = nextMovie;
  currentSubtitles = subtitles;
  const status = movie?.status;
  const ready = status === 'ready';
  const localSource = local.update(movie);
  const showProgress = status === 'uploading' || status === 'processing';
  node('movie-title').textContent = movie?.kind === 'local' ? `Local copy: ${movie.originalName}` : movie?.originalName ?? 'The room is quiet.';
  moviePanel.dataset.state = status || 'empty';
  node('projector').toggleAttribute('hidden', Boolean(movie));
  const destination = movie ? node('actions') : node('empty-actions');
  if (node('sources').parentElement !== destination) destination.prepend(node('sources'));
  node('steps').hidden = !showProgress;
  if (!showProgress) showMessage(node('upload-progress'), '');
  node('retry-upload').hidden = status !== 'failed';
  node('add-subtitles').hidden = !ready;
  node('remove-movie').hidden = !movie;
  movieProgress.hidden = !showProgress;
  audioForm.hidden = status !== 'awaiting_choice';
  const notes = {
    uploading: 'Uploading movie…',
    awaiting_choice: 'Choose the audio track everyone will hear.',
    processing: 'Preparing movie…',
    failed: movie?.error,
  };
  showMessage(node('movie-note'), status ? notes[status] ?? '' : 'Drop a movie here or choose a file to watch together.');
  node('player').hidden = !ready || (movie.kind === 'local' && !localSource);
  moviePanel.hidden = !node('player').hidden;
  if (showProgress) movieProgress.value = status === 'uploading' ? movie.uploadedBytes / movie.sizeBytes : movie.progress;
  if (status === 'awaiting_choice') {
    const select = node('audio-choice');
    select.parentElement.hidden = select.disabled = movie.audioChoices.length < 2;
    const choice = movie.videoChoice;
    node('video-options').hidden = !choice;
    if (choice) {
      node('movie-note').textContent = 'Source · ' + choice.class.toUpperCase() + (choice.hdr ? ' HDR' : '');
      node('video-mode').replaceChildren(...choice.options.map(mode => new Option(
        mode === 'copy' ? 'Keep original video' : 'Convert to H.264', mode)));
      node('conversion-note').textContent = 'Conversion re-encodes the video and may take hours on a small cloud VM. Prefer your home PC.'
        + (choice.hdr && !choice.toneMap ? ' HDR colours may look washed out without tone mapping.' : '');
    }
    select.replaceChildren(...movie.audioChoices.map(choice => {
      const text = [choice.title, choice.language, choice.codec, choice.channels ? `${choice.channels} ch` : '']
        .filter(Boolean).join(' · ');
      return new Option(text || `Track ${choice.index}`, String(choice.index));
    }));
  }
  if (status === 'failed' && !uploading) node('retry-upload').hidden = false;
  if (ready) {
    node('retry-upload').hidden = true;
    showMessage(node('upload-progress'), '');
  }
  if (!ready) subtitleForm.hidden = true;
  showMessage(node('bandwidth'), movie?.bitrateKbps > 25_000
    ? `High bitrate. Each viewer needs about ${Math.ceil(movie.bitrateKbps * 1.3 / 1000)} Mbps to avoid stalls.` : '');
  const source = ready && movie.kind === 'server' ? `/media/${id}/movie.mp4?v=${movie.version}` : localSource;
  player.setSource(movie, source);
  chat.title(stage(movie, source, id));
  showTracks(subtitles);
  updateMembers(members);
}

function sample({ drift, authState, rate, readyState, offset, rttMs }) {
  currentPlayback = authState;
  updateHold();
  if (debug) {
    window.__wt.drift.push(drift);
    Object.assign(window.__wt, { authState, rttMs });
  }
  if (diagnostics) {
    node('diagnostics').textContent = [
      `RTT ${rttMs} ms`, `Clock offset ${offset.toFixed(1)} ms`, `Drift ${drift.toFixed(3)} s`,
      `Rate ${rate.toFixed(3)} · readyState ${readyState}`,
      `Version ${authState?.version ?? '—'} · hold ${authState?.hold ?? 'none'}`,
    ].join('\n');
  }
}

async function enter() {
  const details = await request(api);
  limits = details.limits;
  joinForm.hidden = true;
  node('room').hidden = false;
  node('connection').hidden = false;
  if (socket) return;

  socket = window.io({ autoConnect: false, transports: ['websocket'], auth: { roomId: id } });
  const clock = createClock(socket);
  chat = createChat(socket);
  socket.on(events.chatMessage, toast);
  player = createPlayer({
    socket, clock, video, gate: node('join-gate'), join: node('join-movie'), onError: alert, onSample: sample,
  });
  local = createLocalCopy({
    socket, currentMovie: () => movie, onError: alert, confirmChange,
    onSource() {
      showMovie(movie, currentSubtitles);
      if (currentPlayback) player.init(currentPlayback);
    },
  });
  socket.on('connect', () => {
    const active = socket;
    capabilities().then(caps => {
      if (active.connected) active.emit(events.memberCaps, caps, () => {});
    });
    node('connection').classList.remove('offline');
    showMessage(node('connection'), 'Connected');
  });
  socket.on('disconnect', () => {
    node('connection').classList.add('offline');
    showMessage(node('connection'), 'Reconnecting…');
  });
  socket.on('connect_error', error => {
    if (error.message === 'room_full') alert('This room is full.');
    if (error.message === 'unauthorized') {
      node('room').hidden = true;
      node('connection').hidden = true;
      joinForm.hidden = false;
      socket = null;
    }
    if (error.message === 'room_not_found') alert('Room not found.');
  });
  socket.on(events.sessionReplaced, () => {
    socket.disconnect();
    showMessage(node('connection'), 'Session replaced');
    alert('This room was opened in another tab.');
  });
  socket.on(events.roomDeleted, () => location.assign('/'));
  socket.on(events.roomSettings, next => {
    settings = next;
    permissions();
    updateMembers(members);
  });
  socket.on(events.roomInit, data => {
    viewerId = data.you.memberId;
    clock.seed(data.serverNow);
    document.querySelector('.room-layout').classList.remove('connecting');
    chat.history(data.chat, viewerId);
    currentPlayback = data.playback;
    showMovie(data.movie, data.subtitles);
    updateMembers(data.members);
    local.reconnect();
    player.init(data.playback);
  });
  socket.on(events.memberUpdate, ({ members }) => updateMembers(members));
  socket.on(events.movieStatus, ({ movie, subtitles }) => showMovie(movie, subtitles));
  socket.on(events.playerState, state => {
    currentPlayback = state;
    updateHold();
    player.apply(state);
  });
  node('diagnostics').hidden = !diagnostics;
  showMovie(details.movie, details.subtitles);
  socket.connect();
}

async function startUpload(file) {
  if (!file || uploading) return;
  lastFile = file;
  uploading = true;
  node('upload-movie').disabled = true;
  node('retry-upload').hidden = true;
  alert('');
  const number = value => (value / 1024 ** 2).toFixed(1);
  try {
    if (file.size > limits.maxUploadBytes) throw new Error('The movie exceeds the upload size limit.');
    const uploadId = await uploadFile({
      roomId: id, file, chunkBytes: limits.chunkBytes,
      onProgress({ bytes, sizeBytes, percent, bytesPerSecond, secondsRemaining }) {
        const time = secondsRemaining === null ? '' : ` · ${Math.ceil(secondsRemaining)} s remaining`;
        showMessage(node('upload-progress'),
          `${number(bytes)} / ${number(sizeBytes)} MiB · ${percent.toFixed(1)}% · ${number(bytesPerSecond)} MiB/s${time}`);
      },
    });
    await request(`${api}/upload/${uploadId}/complete`, { method: 'POST' });
    clearUpload(id);
  } catch (error) {
    alert(error.message);
    moviePanel.hidden = false;
    node('retry-upload').hidden = false;
  } finally {
    uploading = false;
    permissions();
  }
}

document.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  moviePanel.classList.add('dragging');
});
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget) moviePanel.classList.remove('dragging');
});
document.addEventListener('drop', event => {
  event.preventDefault();
  moviePanel.classList.remove('dragging');
  const file = event.dataTransfer.files[0];
  if (file && socket?.connected && !node('upload-movie').disabled) confirmChange(() => startUpload(file));
});
node('upload-movie').addEventListener('click', () => confirmChange(() => movieInput.click()));
movieInput.addEventListener('change', () => {
  startUpload(movieInput.files[0]);
  movieInput.value = '';
});
node('retry-upload').addEventListener('click', () => {
  if (lastFile) startUpload(lastFile);
  else movieInput.click();
});
node('remove-movie').addEventListener('click', () => confirmChange(async () => {
  try {
    await request(`${api}/movie`, { method: 'DELETE' });
  } catch (error) {
    alert(error.message);
  }
}, true));
audioForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = audioForm.querySelector('button');
  button.disabled = true;
  alert('');
  try {
    const selection = {};
    if (movie.audioChoices.length > 1) selection.audioIndex = Number(node('audio-choice').value);
    if (movie.videoChoice) selection.videoMode = node('video-mode').value;
    await postJson(`${api}/movie/process`, selection);
  } catch (error) {
    alert(error.message);
  } finally {
    permissions();
  }
});
node('add-subtitles').addEventListener('click', () => { subtitleForm.hidden = !subtitleForm.hidden; });
subtitleForm.addEventListener('submit', async event => {
  event.preventDefault();
  const { file, label, lang } = Object.fromEntries(new FormData(subtitleForm));
  const query = new URLSearchParams({ label, lang });
  alert('');
  try {
    await request(`${api}/subtitles?${query}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
    });
    subtitleForm.reset();
    subtitleForm.hidden = true;
  } catch (error) {
    alert(error.message);
  }
});
node('copy-invite').addEventListener('click', async () => {
  const invite = new URL(`/room/${id}`, location.origin).href;
  try {
    await navigator.clipboard.writeText(invite);
    node('admit').textContent = 'Copied';
    const use = node('copy-invite').querySelector('use');
    use.setAttribute('href', '/icons.svg#check');
    setTimeout(() => {
      node('admit').textContent = 'Admit two';
      use.setAttribute('href', '/icons.svg#copy');
    }, 2000);
  } catch {
    const input = node('invite-link');
    input.value = invite;
    input.hidden = false;
    input.focus();
    input.select();
  }
});
document.addEventListener('keydown', event => {
  if (event.key.toLowerCase() === 'd' && !event.repeat
    && !event.ctrlKey && !event.metaKey && !event.altKey
    && !event.target.closest?.('input, textarea, select, [contenteditable]')) {
    diagnostics = !diagnostics;
    node('diagnostics').hidden = !diagnostics;
  }
});

if (isRoomId(id)) {
  node('room-code').textContent = id;
  roomForm(joinForm, async ({ name, password }) => {
    await postJson(`${api}/join`, { name, password });
    joinForm.reset();
    await enter();
  });
  try {
    await enter();
  } catch (error) {
    if (error.status === 401) joinForm.hidden = false;
    else showMessage(node('room-error'), error.message);
  }
} else {
  showMessage(node('room-error'), 'Room not found.');
}
