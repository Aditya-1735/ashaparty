import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCommand, driftAction, expectedPosition, pickClockSample } from '../../shared/sync.js';
import { chatText, clockPing, playerBuffering, playerCommand } from '../../shared/protocol.js';
import { createRoomState } from '../../server/roomState.js';

const initial = { playing: false, position: 3, at: 1000, version: 0, hold: null, resumeAfterHold: false };
const playing = { ...initial, playing: true };
const held = { ...initial, hold: 'buffering', resumeAfterHold: true };

test('expected playback follows the anchor without exceeding the duration', () => {
  for (const [state, now, duration, position] of [
    [initial, 4000, 10, 3], [playing, 4000, 10, 6], [held, 4000, 10, 3],
    [playing, 999, 10, 3], [playing, 40_000, 10, 10], [initial, 4000, 2, 2],
  ]) assert.equal(expectedPosition(state, now, duration), position);
});

test('play, pause and seek update the anchor, respecting a buffering hold', () => {
  assert.deepEqual(applyCommand(initial, { type: 'play', at: 9000, position: 4 }, 8000), {
    ...playing, at: 8000, position: 4, version: 1,
  });
  assert.deepEqual(applyCommand(held, { type: 'pause', at: 1000, position: 7 }, 8000), {
    ...initial, at: 6000, position: 7, version: 1,
  });
  assert.equal(applyCommand(held, { type: 'play', at: 7500, position: 5 }, 8000), held);
  assert.deepEqual(applyCommand(held, { type: 'seek', at: 7500, position: 7 }, 8000), {
    ...held, at: 7500, position: 7, version: 1,
  });
  assert.equal(applyCommand(playing, { type: 'seek', at: 7500, position: 7 }, 8000).playing, true);
});

test('drift correction uses both thresholds, hysteresis and rate limits', () => {
  for (const [drift, adjusting, rate] of [
    [0.0999, false, 1], [0.1, false, 0.95], [-0.1, false, 1.05], [1.5, false, 0.95],
    [-1.5, false, 1.05], [0.03999, true, 1], [0.04, true, 0.98], [-0.08, true, 1.04],
  ]) assert.deepEqual(driftAction(drift, adjusting), { type: 'rate', rate });
  assert.deepEqual(driftAction(1.50001, false), { type: 'seek' });
  assert.deepEqual(driftAction(-1.50001, true), { type: 'seek' });
});

test('clock sync keeps the sample with the lowest round-trip time', () => {
  const samples = [{ rtt: 40, offset: 3 }, { rtt: 15, offset: 1 }, { rtt: 30, offset: 2 }];
  assert.equal(pickClockSample(samples), samples[1]);
  assert.equal(pickClockSample([]), null);
});

test('protocol validators reject extra fields, wrong types and invalid numbers', () => {
  const command = { type: 'seek', position: 15, at: 40, movieVersion: 0 };
  assert.deepEqual(playerCommand(command), { value: command });
  for (const invalid of [null, {}, { ...command, type: 'stop' }, { ...command, position: -1 },
    { ...command, position: NaN }, { ...command, at: Infinity }, { ...command, movieVersion: 1.5 }]) {
    assert.equal(playerCommand(invalid).error, 'invalid_payload');
  }
  assert.deepEqual(clockPing({ t0: 30, rttMs: 12 }).value, { t0: 30, rttMs: 12 });
  assert.equal(clockPing({ rttMs: 12 }).error, 'invalid_payload');
  assert.equal(clockPing({ t0: 30, rttMs: NaN }).error, 'invalid_payload');
  assert.equal(playerBuffering({ buffering: false }).value.buffering, false);
  assert.equal(playerBuffering({ buffering: 'false' }).error, 'invalid_payload');
  assert.equal(playerBuffering({ buffering: true, extra: 1 }).error, 'invalid_payload');
  assert.equal(chatText({ text: ' one\n\ttwo ' }).value, 'one\ntwo');
  assert.equal(chatText({ text: 'a'.repeat(1001) }).error, 'too_long');
});

test('hold timeout resumes at the same position with a scheduled start', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2000 });
  const changes = [];
  const member = { memberId: 'member', buffering: false };
  const room = { id: 'room', movie: { status: 'ready', kind: 'server', durationSec: 60 }, playback: playing };
  const state = createRoomState({ schedule() {}, system: async () => {} }, { holdTimeoutMs: 20_000 },
    () => new Map([['member', member]]), (_room, value) => changes.push(value));
  state.report(room, member, true);
  assert.equal(changes[0].reason, 'hold');
  assert.equal(changes[0].position, 4);
  t.mock.timers.tick(19_999);
  assert.equal(room.playback.hold, 'buffering');
  t.mock.timers.tick(1);
  assert.equal(changes[1].reason, 'resume');
  assert.equal(changes[1].at, 22_500);
  assert.equal(changes[1].position, 4);
  assert.equal(changes[1].playing, true);
});
