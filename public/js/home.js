import { isRoomId } from '/shared/protocol.js';
import { postJson, roomForm } from './api.js';

const codeInput = document.querySelector('[name="code"]');
const copy = document.querySelector('#copy-code');
const link = document.querySelector('#invite-link');
let feedback;
function updateTicket() {
  clearTimeout(feedback);
  link.hidden = true;
  copy.disabled = !isRoomId(codeInput.value.toUpperCase());
  copy.querySelector('span').textContent = 'Admit two';
  copy.querySelector('use').setAttribute('href', '/icons.svg#copy');
}
codeInput.addEventListener('input', updateTicket);
copy.addEventListener('click', async () => {
  const id = codeInput.value.toUpperCase();
  if (!isRoomId(id)) return;
  const url = new URL('/room/' + id, location.origin).href;
  try {
    await navigator.clipboard.writeText(url);
    copy.querySelector('span').textContent = 'Copied';
    copy.querySelector('use').setAttribute('href', '/icons.svg#check');
    feedback = setTimeout(updateTicket, 2000);
  } catch {
    link.value = url;
    link.hidden = false;
    link.select();
  }
});

roomForm(document.querySelector('#create'), async ({ name, password }) => {
  const { roomId } = await postJson('/api/rooms', { name, password });
  location.assign(`/room/${roomId}`);
});

roomForm(document.querySelector('#join'), async ({ code, name, password }) => {
  if (!isRoomId(code)) throw new Error('Enter a valid room code.');
  await postJson(`/api/rooms/${code}/join`, { name, password });
  location.assign(`/room/${code}`);
});
