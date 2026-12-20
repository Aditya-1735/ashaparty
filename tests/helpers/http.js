import assert from 'node:assert/strict';

export const password = 'room-password';

export function json(body) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export async function createRoom(url, name = 'Maya') {
  const response = await fetch(`${url}/api/rooms`, json({ name, password }));
  assert.equal(response.status, 201);
  const { roomId, memberId } = await response.json();
  const setCookie = response.headers.get('set-cookie');
  return { roomId, memberId, setCookie, cookie: setCookie.split(';')[0] };
}
