import { showMessage } from './api.js';

function read(key, fallback) {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function remember(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Preferences only last until reload when storage is disabled.
  }
}

function icon(button, label, symbol) {
  button.title = label;
  button.setAttribute('aria-label', label);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '/icons.svg#' + symbol);
  svg.append(use);
  button.replaceChildren(svg);
}

function timestamp(seconds) {
  const whole = Math.floor(seconds || 0);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const pad = number => String(number).padStart(2, '0');
  return (hours ? hours + ':' + pad(minutes) : minutes) + ':' + pad(whole % 60);
}

/** @param {HTMLVideoElement} video */
export function createControls(video) {
  const get = id => document.getElementById(id);
  const layout = document.querySelector('.room-layout');
  const play = get('play-toggle');
  const seek = get('seek');
  const volume = get('volume');
  const tracks = get('subtitle-choice');
  const gate = get('join-gate');
  const chat = get('chat-toggle');
  const fullscreen = get('fullscreen');
  const isFull = () => (document.fullscreenElement ?? document.webkitFullscreenElement) === layout;
  let dragging = false;
  let idleTimer;
  let toastTimer;

  function wake() {
    clearTimeout(idleTimer);
    layout.classList.remove('idle');
    if (isFull() && !video.paused) {
      idleTimer = setTimeout(() => {
        if (!video.paused && !dragging) layout.classList.add('idle');
      }, 3000);
    }
  }

  function updatePlay() {
    icon(play, video.paused ? 'Play' : 'Pause', video.paused ? 'play' : 'pause');
    wake();
  }
  function togglePlay() {
    if (play.disabled || !gate.hidden) return;
    if (!get('countdown').hidden) return get('start-count').click();
    if (video.paused) video.play().catch(() => { gate.hidden = false; });
    else video.pause();
  }
  play.addEventListener('click', togglePlay);
  updatePlay();
  icon(chat, 'Chat', 'chat');
  icon(fullscreen, 'Fullscreen', 'expand');
  video.addEventListener('play', updatePlay);
  video.addEventListener('pause', updatePlay);

  function time(value) {
    const label = timestamp(value) + ' / ' + timestamp(video.duration);
    get('position').textContent = label;
    seek.setAttribute('aria-valuenow', String(value));
    seek.setAttribute('aria-valuetext', label);
  }
  function syncTime() {
    if (dragging || !Number.isFinite(video.duration)) return;
    seek.max = video.duration;
    seek.value = video.currentTime;
    time(video.currentTime);
  }
  function buffered() {
    const ranges = get('buffered');
    ranges.replaceChildren();
    if (!Number.isFinite(video.duration) || !video.duration) return;
    for (let i = 0; i < video.buffered.length; i++) {
      const span = document.createElement('span');
      const start = video.buffered.start(i);
      span.style.setProperty('left', 100 * start / video.duration + '%');
      span.style.setProperty('width', 100 * (video.buffered.end(i) - start) / video.duration + '%');
      ranges.append(span);
    }
  }
  video.addEventListener('timeupdate', syncTime);
  video.addEventListener('durationchange', syncTime);
  video.addEventListener('progress', buffered);
  video.addEventListener('emptied', buffered);
  seek.addEventListener('input', () => {
    dragging = true;
    time(seek.valueAsNumber);
  });
  seek.addEventListener('change', () => {
    dragging = false;
    if (!seek.disabled && gate.hidden) video.currentTime = seek.valueAsNumber;
    wake();
  });
  seek.addEventListener('pointercancel', () => {
    dragging = false;
    syncTime();
  });

  const saved = Number(read('volume', '1'));
  video.volume = saved >= 0 && saved <= 1 ? saved : 1;
  video.muted = read('muted', 'false') === 'true';
  function updateVolume() {
    volume.value = video.volume;
    icon(get('mute'), video.muted ? 'Unmute' : 'Mute', video.muted ? 'muted' : 'volume');
    remember('volume', video.volume);
    remember('muted', video.muted);
  }
  updateVolume();
  video.addEventListener('volumechange', updateVolume);
  volume.addEventListener('input', () => {
    video.volume = volume.valueAsNumber;
    video.muted = false;
  });
  get('mute').addEventListener('click', () => { video.muted = !video.muted; });

  function selectTrack() {
    for (const el of video.querySelectorAll('track')) {
      el.track.mode = el.src === tracks.value ? 'showing' : 'disabled';
    }
  }
  function refreshTracks() {
    const options = [...video.querySelectorAll('track')].map(el => new Option(el.label, el.src));
    tracks.replaceChildren(new Option('Off', ''), ...options);
    const selected = read('subtitle:' + location.pathname, '');
    if (options.some(option => option.value === selected)) tracks.value = selected;
    selectTrack();
  }
  tracks.addEventListener('change', () => {
    remember('subtitle:' + location.pathname, tracks.value);
    selectTrack();
  });
  new MutationObserver(refreshTracks).observe(video, { childList: true });
  refreshTracks();

  function showChat(open) {
    layout.classList.toggle('chat-closed', !open);
    chat.setAttribute('aria-expanded', String(open));
    if (open) get('chat-toast').hidden = true;
    wake();
  }
  function changed() {
    icon(fullscreen, isFull() ? 'Exit fullscreen' : 'Fullscreen', isFull() ? 'collapse' : 'expand');
    showChat(!isFull());
  }
  async function toggleFullscreen() {
    try {
      if (isFull()) await (document.exitFullscreen ?? document.webkitExitFullscreen).call(document);
      else if (layout.requestFullscreen || layout.webkitRequestFullscreen) {
        await (layout.requestFullscreen ?? layout.webkitRequestFullscreen).call(layout);
      } else if (video.webkitEnterFullscreen) {
        showMessage(get('fullscreen-note'), 'Chat is hidden during native fullscreen.');
        video.webkitEnterFullscreen();
      } else showMessage(get('fullscreen-note'), 'Fullscreen is unavailable on this device.');
    } catch {
      showMessage(get('fullscreen-note'), 'Could not switch fullscreen mode.');
    }
  }
  chat.addEventListener('click', () => showChat(layout.classList.contains('chat-closed')));
  fullscreen.addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', changed);
  document.addEventListener('webkitfullscreenchange', changed);
  layout.addEventListener('pointermove', wake);
  layout.addEventListener('focusin', wake);
  document.addEventListener('keydown', event => {
    if (get('player').hidden || event.altKey || event.ctrlKey || event.metaKey
      || event.target.closest('input, textarea, select, [contenteditable], dialog')) return;
    const key = event.key.toLowerCase();
    if (key === ' ' && event.target.closest('button')) return;
    const steps = { arrowleft: -5, arrowright: 5, j: -10, l: 10 };
    if (key === ' ' || key === 'k') togglePlay();
    else if (Object.hasOwn(steps, key)) {
      if (seek.disabled || !gate.hidden || !Number.isFinite(video.duration)) return;
      video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + steps[key]));
    } else if (key === 'm') video.muted = !video.muted;
    else if (key === 'f' || (key === 'escape' && isFull())) toggleFullscreen();
    else if (key === 'c') chat.click();
    else return;
    event.preventDefault();
    wake();
  });
  return message => {
    if (!isFull() || !layout.classList.contains('chat-closed') || message.kind !== 'user') return;
    const toast = get('chat-toast');
    showMessage(toast, message.name + ' · ' + message.text);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 5000);
  };
}
