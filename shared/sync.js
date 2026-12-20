export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** @param {{playing: boolean, position: number, at: number, hold: string|null}} state */
export function expectedPosition(state, now, durationSec) {
  const elapsed = state.playing && state.hold === null ? Math.max(0, now - state.at) / 1000 : 0;
  return clamp(state.position + elapsed, 0, durationSec);
}

export function applyCommand(state, command, now) {
  if (state.hold && ['play','countdown'].includes(command.type)) return state;
  const next = {
    ...state, position: command.position, at: clamp(command.at, now - 2000, now), version: state.version + 1,
  };
  if (command.type === 'seek') return next;
  if (command.type === 'countdown') return { ...next, playing: true, at: now + 3000, hold: null, resumeAfterHold: false };
  return { ...next, playing: command.type === 'play', hold: null, resumeAfterHold: false };
}

/** @param {number} drift @param {boolean} adjusting */
export function driftAction(drift, adjusting) {
  const absolute = Math.abs(drift);
  if (absolute > 1.5) return { type: 'seek' };
  if (absolute < (adjusting ? 0.04 : 0.10)) return { type: 'rate', rate: 1 };
  return { type: 'rate', rate: 1 - clamp(drift * 0.5, -0.05, 0.05) };
}

/** @param {{rtt: number, offset: number}[]} samples */
export function pickClockSample(samples) {
  return samples.reduce((best, sample) => !best || sample.rtt < best.rtt ? sample : best, null);
}
