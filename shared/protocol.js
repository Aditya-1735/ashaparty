export const ROOM_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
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
