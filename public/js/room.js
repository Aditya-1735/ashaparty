import { isRoomId } from '/shared/protocol.js';
import { postJson, request, roomForm, showMessage } from './api.js';

const id = location.pathname.split('/')[2]?.toUpperCase();
const joinForm = document.querySelector('#join');
const room = document.querySelector('#room');
const error = document.querySelector('#room-error');
const inviteResult = document.querySelector('#invite-result');

async function enter() {
  await request(`/api/rooms/${id}`);
  joinForm.hidden = true;
  room.hidden = false;
}

if (isRoomId(id)) {
  document.querySelector('#room-code').textContent = id;
  roomForm(joinForm, async ({ name, password }) => {
    await postJson(`/api/rooms/${id}/join`, { name, password });
    joinForm.reset();
    await enter();
  });
  try {
    await enter();
  } catch (failure) {
    if (failure.status === 401) joinForm.hidden = false;
    else showMessage(error, failure.message);
  }
} else {
  showMessage(error, 'Room not found.');
}

document.querySelector('#copy-invite').addEventListener('click', async () => {
  const invite = new URL(`/room/${id}`, location.origin).href;
  try {
    await navigator.clipboard.writeText(invite);
    showMessage(inviteResult, 'Invite link copied.');
  } catch {
    showMessage(inviteResult, invite);
  }
});
