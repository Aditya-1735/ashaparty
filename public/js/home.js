import { isRoomId } from '/shared/protocol.js';
import { postJson, roomForm } from './api.js';

roomForm(document.querySelector('#create'), async ({ name, password }) => {
  const { roomId } = await postJson('/api/rooms', { name, password });
  location.assign(`/room/${roomId}`);
});

roomForm(document.querySelector('#join'), async ({ code, name, password }) => {
  if (!isRoomId(code)) throw new Error('Enter a valid room code.');
  await postJson(`/api/rooms/${code}/join`, { name, password });
  location.assign(`/room/${code}`);
});
