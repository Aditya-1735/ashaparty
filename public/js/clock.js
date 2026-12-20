import { events } from '/shared/protocol.js';
import { pickClockSample } from '/shared/sync.js';

export function createClock(socket) {
  let offset = 0;
  let rttMs = 0;
  let samples = [];
  let nextPing;
  let interval;
  let generation = 0;

  function stop() {
    generation++;
    clearTimeout(nextPing);
    clearInterval(interval);
  }

  function sample(count, current = generation) {
    if (current !== generation || !socket.connected) return;
    const t0 = Date.now();
    socket.timeout(2000).emit(events.clockPing, { t0, rttMs }, (error, response) => {
      const t1 = Date.now();
      if (error || current !== generation || !response?.ok || response.t0 !== t0) return;
      const rtt = t1 - t0;
      if (rtt < 0) return;
      samples.push({ rtt, offset: response.serverNow - (t0 + rtt / 2) });
      if (samples.length > 16) samples.shift();
      const best = pickClockSample(samples);
      offset = best.offset;
      rttMs = best.rtt;
    });
    if (count > 1) nextPing = setTimeout(() => sample(count - 1, current), 150);
  }

  socket.on('connect', () => {
    stop();
    samples = [];
    rttMs = 0;
    sample(8);
    interval = setInterval(() => sample(4), 30_000);
  });
  socket.on('disconnect', stop);

  return {
    seed(serverNow) { if (!samples.length) offset = serverNow - Date.now(); },
    serverTime: () => Date.now() + offset,
    snapshot: () => ({ offset, rttMs }),
  };
}
