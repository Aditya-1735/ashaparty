import { events } from '/shared/protocol.js';
import { clamp, driftAction, expectedPosition } from '/shared/sync.js';

export function createPlayer({ socket, clock, video, gate, join, onError, onSample }) {
  let authState = null;
  let lastVersion = -1;
  let movie = null;
  let source = null;
  let unlocked = false;
  let lastBuffering = null;
  let startTimer;
  let waitingTimer;
  let seekTimer;
  let lastSeekAt = -Infinity;
  let lastPlayAt = -Infinity;
  let instructedRate = 1;

  const duration = () => movie?.durationSec ?? 0;
  const position = () => expectedPosition(authState, clock.serverTime(), duration());
  const usable = () => Boolean(movie?.status === 'ready' && source);
  const setRate = rate => {
    instructedRate = rate;
    if (video.playbackRate !== rate) video.playbackRate = rate;
  };

  function to(time, certainty = 0.05) {
    if (Math.abs(video.currentTime - time) <= certainty) return;
    lastSeekAt = performance.now();
    video.currentTime = time;
  }

  function send(event, payload, done = () => {}) {
    if (!socket.connected) return;
    socket.timeout(3000).emit(event, payload, (error, response) => {
      if (!error && response?.ok) done();
      if (response?.error === 'rate_limited') onError('Playback controls are being used too quickly.');
    });
  }

  function command(type, time = video.currentTime) {
    if (!usable() || !unlocked || !authState) return;
    send(events.playerCommand, {
      type, position: clamp(time, 0, duration()), at: clock.serverTime(), movieVersion: movie.version,
    });
  }

  function buffer(buffering) {
    if (!usable() || !socket.connected || lastBuffering === buffering) return;
    lastBuffering = buffering;
    send(events.playerBuffering, { buffering });
  }

  function ready() {
    clearTimeout(waitingTimer);
    if (video.readyState >= 3 && !video.seeking && lastBuffering === true && authState
      && Math.abs(video.currentTime - position()) < 0.5) buffer(false);
  }

  function attemptPlay() {
    if (!usable() || !unlocked || !video.paused) return;
    const attemptedSource = source;
    lastPlayAt = performance.now();
    video.play().catch(error => {
      if (source !== attemptedSource || error.name === 'AbortError') return;
      if (error.name === 'NotAllowedError') {
        unlocked = false;
        gate.hidden = false;
      } else onError('The browser could not play this movie.');
    });
  }

  function reconcile() {
    clearTimeout(startTimer);
    if (!usable() || !authState) return;
    if (!authState.playing || authState.hold) {
      video.pause();
      to(authState.position);
      setRate(1);
      ready();
      return;
    }
    const until = authState.at - clock.serverTime();
    if (until > 0) {
      to(authState.position);
      video.pause();
      startTimer = setTimeout(reconcile, Math.max(1, until));
    } else {
      to(position(), 0.3);
      attemptPlay();
    }
    ready();
  }

  const count = document.getElementById('countdown');
  const start = document.getElementById('start-count');
  let tick;
  function countdown() {
    clearTimeout(tick);
    const left = authState?.playing ? authState.at - clock.serverTime() : 0;
    count.hidden = left <= 0 || (authState?.reason !== 'countdown' && left <= 500 && count.hidden);
    start.textContent = count.hidden ? 'Start in 3…' : 'Cancel';
    if (count.hidden) return;
    count.textContent = Math.min(3, Math.ceil(left / 1000));
    tick = setTimeout(countdown, Math.min(left, 80));
  }
  start.onclick = () => command(count.hidden ? 'countdown' : 'pause');

  function apply(state) {
    if (state.version <= lastVersion) return;
    lastVersion = state.version;
    authState = state;
    countdown();
    reconcile();
  }

  function setSource(nextMovie, nextSource) {
    movie = nextMovie;
    if (source === nextSource) return;
    source = nextSource;
    authState = null;
    countdown();
    clearTimeout(startTimer);
    clearTimeout(waitingTimer);
    clearTimeout(seekTimer);
    lastBuffering = null;
    unlocked = false;
    video.pause();
    if (source) video.src = source;
    else video.removeAttribute('src');
    video.load();
    gate.hidden = !source;
  }

  join.addEventListener('click', () => {
    if (!usable()) return;
    unlocked = true;
    gate.hidden = true;
    attemptPlay();
    reconcile();
  });

  video.addEventListener('loadedmetadata', reconcile);
  video.addEventListener('canplay', ready);
  video.addEventListener('playing', ready);
  video.addEventListener('error', () => { if (source) onError('The browser could not load this movie.'); });
  video.addEventListener('play', () => {
    if (!authState || !unlocked || authState.playing) return;
    if (authState.hold) {
      video.pause();
      return;
    }
    // A click to unlock a paused movie briefly calls play in the same user gesture.
    if (!video.paused) command('play');
  });
  video.addEventListener('pause', () => {
    if (!authState?.playing || video.ended || !video.paused || clock.serverTime() < authState.at) return;
    lastPlayAt = performance.now();
    command('pause');
  });
  video.addEventListener('seeked', () => {
    lastSeekAt = performance.now();
    ready();
    clearTimeout(seekTimer);
    seekTimer = setTimeout(() => {
      if (authState && Math.abs(video.currentTime - position()) >= 0.5) command('seek');
    }, 200);
  });
  video.addEventListener('ended', () => command('pause', duration()));
  video.addEventListener('ratechange', () => {
    if (Math.abs(video.playbackRate - instructedRate) > 0.001) setRate(1);
  });
  video.addEventListener('waiting', () => {
    clearTimeout(waitingTimer);
    waitingTimer = setTimeout(() => {
      if (video.readyState < 3) buffer(true);
    }, 400);
  });

  setInterval(() => {
    const now = performance.now();
    let drift = 0;
    if (authState && usable()) {
      drift = video.currentTime - position();
      if (authState.playing && !authState.hold && clock.serverTime() >= authState.at) {
        if (video.paused && !video.ended && now - lastPlayAt >= 2000) attemptPlay();
        if (!video.paused && !video.seeking && video.readyState >= 3 && now - lastSeekAt >= 1500) {
          const action = driftAction(drift, instructedRate !== 1);
          if (action.type === 'seek') {
            to(position(), 0);
            setRate(1);
          } else setRate(action.rate);
        }
      }
    }
    onSample({ drift, authState, rate: video.playbackRate, readyState: video.readyState, ...clock.snapshot() });
  }, 500);

  return {
    apply, setSource,
    init(state) {
      lastVersion = -1;
      lastBuffering = null;
      if (usable()) buffer(true);
      apply(state);
    },
  };
}
