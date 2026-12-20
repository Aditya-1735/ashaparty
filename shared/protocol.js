export const ROOM_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const reactions = Object.freeze(['❤️','😂','😮','😢','👏','🔥','🍿','👍']);
export const events = Object.freeze({
  reactionSend: 'reaction:send',
  reactionShow: 'reaction:show',
  clockPing: 'clock:ping',
  playerCommand: 'player:command',
  playerBuffering: 'player:buffering',
  memberFile: 'member:file',
  memberCaps: 'member:caps',
  movieSetLocal: 'movie:setLocal',
  chatSend: 'chat:send',
  roomInit: 'room:init',
  roomSettings: 'room:settings',
  playerState: 'player:state',
  memberUpdate: 'member:update',
  movieStatus: 'movie:status',
  chatMessage: 'chat:message',
  sessionReplaced: 'session:replaced',
  roomDeleted: 'room:deleted',
});

export const movieStatuses = Object.freeze(['uploading', 'awaiting_choice', 'processing', 'ready', 'failed']);

export function canControl(room, memberId) {
  return !room.hostId || room.controls === 'everyone' || room.hostId === memberId;
}

export function validControls(body) {
  return hasFields(body, ['controls']) && ['host', 'everyone'].includes(body.controls);
}
export const conversionCommand = 'ffmpeg -i INPUT -c:v libx264 -crf 18 -preset slow -pix_fmt yuv420p -c:a aac -b:a 192k -movflags +faststart OUTPUT.mp4';
const roomPattern = new RegExp(`^[${ROOM_ALPHABET}]{8}$`);

/** @param {unknown} value */
export function isRoomId(value) {
  return typeof value === 'string' && roomPattern.test(value);
}

/** @param {unknown} value */
export function displayName(value) {
  if (typeof value !== 'string') return null;
  const name = value.replace(/\p{Cc}/gu, '').trim();
  return name && [...name].length <= 24 ? name : null;
}

/** @param {unknown} value @param {string[]} keys */
export function hasFields(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** @param {unknown} payload */
export function chatText(payload) {
  if (!hasFields(payload, ['text']) || typeof payload.text !== 'string') return { error: 'invalid_payload' };
  const text = payload.text.replace(/\p{Cc}/gu, char => char === '\n' ? char : '').trim();
  if (!text) return { error: 'empty' };
  if ([...text].length > 1000) return { error: 'too_long' };
  return { value: text };
}

const nonnegative = value => Number.isFinite(value) && value >= 0;
const validated = (valid, value) => valid ? { value } : { error: 'invalid_payload' };

/** @param {unknown} payload */
export function clockPing(payload) {
  return validated(hasFields(payload, ['t0', 'rttMs']) && nonnegative(payload.t0)
    && nonnegative(payload.rttMs), payload);
}

/** @param {unknown} payload */
export function playerCommand(payload) {
  return validated(hasFields(payload, ['type', 'position', 'at', 'movieVersion'])
    && ['play', 'pause', 'seek', 'countdown'].includes(payload.type)
    && nonnegative(payload.position) && nonnegative(payload.at)
    && Number.isSafeInteger(payload.movieVersion) && payload.movieVersion >= 0, payload);
}

/** @param {unknown} payload */
export function playerBuffering(payload) {
  return validated(hasFields(payload, ['buffering']) && typeof payload.buffering === 'boolean', payload);
}

/** @param {unknown} payload */
export function memberFile(payload) {
  return validated(hasFields(payload, ['ready']) && typeof payload.ready === 'boolean', payload);
}

/** @param {unknown} payload */
export function localMovie(payload) {
  if (!hasFields(payload, ['name', 'sizeBytes', 'durationSec']) || typeof payload.name !== 'string'
    || !Number.isSafeInteger(payload.sizeBytes) || payload.sizeBytes <= 0
    || !nonnegative(payload.durationSec) || payload.durationSec === 0 || payload.durationSec > 86400) {
    return { error: 'invalid_payload' };
  }
  const name = payload.name.replace(/\p{Cc}/gu, '').trim();
  return validated(name && [...name].length <= 255, { ...payload, name });
}
