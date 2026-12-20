import { conversionCommand, events } from '/shared/protocol.js';
import { showMessage } from './api.js';

const conversion = `This file's video cannot be played in a browser as it is. Convert it on your computer with: ${conversionCommand} then choose OUTPUT.mp4.`;

function durationOf(url) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    const timer = setTimeout(() => finish(null), 15_000);
    function finish(duration) {
      clearTimeout(timer);
      video.onloadedmetadata = video.onerror = null;
      video.removeAttribute('src');
      video.load();
      if (Number.isFinite(duration) && duration > 0 && duration <= 86400) resolve(duration);
      else reject(new Error(conversion));
    }
    video.onloadedmetadata = () => finish(video.duration);
    video.onerror = () => finish(null);
    video.src = url;
  });
}

export function createLocalCopy({ socket, currentMovie, onSource, onError, confirmChange }) {
  const input = document.getElementById('local-file');
  const set = document.getElementById('set-local');
  const load = document.getElementById('load-local');
  const warning = document.getElementById('local-warning');
  const anyway = document.getElementById('use-anyway');
  let reference;
  let active;
  let pending;
  let working = false;

  function emit(event, payload) {
    if (!socket.connected) return Promise.reject(new Error('Reconnect to the room before choosing a file.'));
    return socket.timeout(3000).emitWithAck(event, payload).then(response => {
      if (!response?.ok) throw new Error(response?.error === 'room_busy'
        ? 'A movie change is already in progress.' : 'The room could not load the local copy.');
    });
  }

  function clearPending() {
    if (pending) URL.revokeObjectURL(pending.url);
    pending = null;
    showMessage(warning, '');
    anyway.hidden = true;
  }

  function choose(isReference) {
    if (working) return;
    reference = isReference;
    input.click();
  }

  function update(movie) {
    const version = movie?.kind === 'local' ? movie.version : null;
    if (active && active.version !== version) {
      URL.revokeObjectURL(active.url);
      active = null;
    }
    if (pending && pending.version !== version) clearPending();
    load.hidden = version === null || Boolean(active);
    return active?.url ?? null;
  }

  async function attach(selection) {
    await emit(events.memberFile, { ready: true });
    if (currentMovie()?.kind !== 'local' || currentMovie().version !== selection.version) {
      throw new Error('The local reference changed. Choose the file again.');
    }
    if (active) URL.revokeObjectURL(active.url);
    active = selection;
    clearPending();
    onSource();
  }

  set.addEventListener('click', () => confirmChange(() => choose(true)));
  load.addEventListener('click', () => choose(false));
  input.addEventListener('change', async () => {
    const file = input.files[0];
    input.value = '';
    if (!file || working) return;
    working = true;
    clearPending();
    onError('');
    const isReference = reference;
    const before = currentMovie();
    const url = URL.createObjectURL(file);
    let kept = false;
    try {
      const durationSec = await durationOf(url);
      if (isReference) {
        await emit(events.movieSetLocal, { name: file.name, sizeBytes: file.size, durationSec });
      } else if (before?.kind !== 'local' || currentMovie()?.version !== before.version) {
        throw new Error('The local reference changed. Choose the file again.');
      }
      const movie = currentMovie();
      const selection = { url, version: movie.version };
      if (!isReference && (file.size !== movie.sizeBytes || Math.abs(durationSec - movie.durationSec) > 1)) {
        pending = selection;
        kept = true;
        showMessage(warning, 'This looks like a different file, so sync may be off');
        anyway.hidden = false;
        return;
      }
      await attach(selection);
      kept = true;
    } catch (error) {
      onError(error.message);
    } finally {
      if (!kept) URL.revokeObjectURL(url);
      working = false;
    }
  });
  anyway.addEventListener('click', async () => {
    if (!pending || working) return;
    working = true;
    const selected = pending;
    pending = null;
    clearPending();
    try {
      await attach(selected);
    } catch (error) {
      URL.revokeObjectURL(selected.url);
      onError(error.message);
    } finally {
      working = false;
    }
  });

  return {
    update,
    reconnect() {
      if (active) emit(events.memberFile, { ready: true }).catch(error => onError(error.message));
    },
  };
}
