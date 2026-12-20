import { postJson, request } from './api.js';

function transfer(path, offset, blob, progress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PATCH', path);
    xhr.responseType = 'json';
    xhr.timeout = 120_000;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('Upload-Offset', String(offset));
    xhr.upload.onprogress = event => progress(offset + event.loaded);
    xhr.onload = () => {
      if ((xhr.status === 200 || xhr.status === 409) && Number.isSafeInteger(xhr.response?.offset)) {
        resolve(xhr.response.offset);
      } else {
        reject(Object.assign(new Error(xhr.response?.error?.message ?? 'Chunk upload failed.'), {
          status: xhr.status,
        }));
      }
    };
    xhr.onerror = xhr.ontimeout = () => reject(new Error('Connection interrupted during upload.'));
    xhr.send(blob);
  });
}

function readResume(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

export function clearUpload(roomId) {
  try {
    localStorage.removeItem(`wt_upload_${roomId}`);
  } catch {
    // Upload still works when browser storage is unavailable.
  }
}

/** @param {{roomId: string, file: File, chunkBytes: number, onProgress: Function}} options */
export async function uploadFile({ roomId, file, chunkBytes, onProgress }) {
  const key = `wt_upload_${roomId}`;
  const base = `/api/rooms/${roomId}/upload`;
  const info = { roomId, name: file.name, sizeBytes: file.size, lastModified: file.lastModified };
  const saved = readResume(key);
  let uploadId = Object.entries(info).every(([name, value]) => saved?.[name] === value)
    && /^[a-f0-9]{32}$/.test(saved?.uploadId) ? saved.uploadId : null;
  let offset = 0;
  let failures = 0;
  let resync = Boolean(uploadId);
  let samples = [];

  function report(bytes) {
    const now = performance.now();
    samples = samples.filter(sample => now - sample.at <= 10_000);
    const from = samples[0];
    const bytesPerSecond = !from || now <= from.at ? 0 : Math.max(0, (bytes - from.bytes) * 1000 / (now - from.at));
    if (!samples.length || now - samples.at(-1).at >= 100) samples.push({ at: now, bytes });
    onProgress({
      bytes, sizeBytes: file.size, percent: 100 * bytes / file.size,
      bytesPerSecond, secondsRemaining: bytesPerSecond ? (file.size - bytes) / bytesPerSecond : null,
    });
  }

  const warn = event => {
    event.preventDefault();
    event.returnValue = '';
  };

  window.addEventListener('beforeunload', warn);
  try {
    for (;;) {
      const path = uploadId ? `${base}/${uploadId}` : null;
      try {
        if (!uploadId) {
          const created = await postJson(base, { filename: file.name, sizeBytes: file.size });
          ({ uploadId, offset, chunkBytes } = created);
          try {
            localStorage.setItem(key, JSON.stringify({ ...info, uploadId }));
          } catch {
            // Keep the current upload working when browser storage is unavailable.
          }
          samples = [];
          resync = false;
        } else if (resync) {
          let status;
          try {
            status = await request(path);
          } catch (error) {
            if (error.status !== 404) throw error;
            clearUpload(roomId);
            if (failures) throw Object.assign(new Error('The upload was replaced or expired. Pick the file to start again.'), { status: 404 });
            uploadId = null;
            continue;
          }
          if (status.sizeBytes !== file.size) throw Object.assign(new Error('The upload belongs to a different file.'), { status: 409 });
          offset = status.offset;
          resync = false;
          samples = [];
        } else if (offset < file.size) {
          const next = await transfer(path, offset, file.slice(offset, offset + chunkBytes), report);
          if (next === offset) throw new Error('Waiting for the previous chunk to finish.');
          offset = next;
          failures = 0;
        }
        report(offset);
        if (offset === file.size) return uploadId;
      } catch (error) {
        if ((error.status >= 400 && error.status < 500) || ++failures >= 8) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.min(30, 2 ** (failures - 1)) * 1000));
        resync = Boolean(uploadId);
      }
    }
  } finally {
    window.removeEventListener('beforeunload', warn);
  }
}
