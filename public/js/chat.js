import { party } from './party.js';
import { events } from '/shared/protocol.js';
import { showMessage } from './api.js';

export function createChat(socket) {
  const ping = party(socket);
  const list = document.querySelector('#chat-messages');
  const form = document.querySelector('#chat-form');
  const input = document.querySelector('#chat-input');
  const error = document.querySelector('#chat-error');
  let originalTitle = document.title;
  let viewer;
  let previous;
  const more = document.getElementById('new-messages');
  more.onclick = () => {
    list.scrollTop = list.scrollHeight;
    more.hidden = true;
    input.focus();
  };
  list.addEventListener('scroll', () => {
    if (list.scrollHeight - list.scrollTop - list.clientHeight < 32) more.hidden = true;
  });
  let unread = 0;
  const seen = new Set();

  function message(data, historical = false) {
    if (seen.has(data.id)) return;
    seen.add(data.id);
    const pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 32;
    const item = document.createElement('li');
    item.className = `chat-${data.kind}`;
    if (data.kind === 'system' && / (played|paused) at \d/.test(data.text)) item.classList.add('play-notice');
    if (!historical && data.kind === 'user' && data.memberId !== viewer) ping();
    if (data.kind === 'user') {
      item.classList.toggle('own', data.memberId === viewer);
      item.classList.toggle('grouped', previous === data.memberId);
      const name = document.createElement('strong');
      name.textContent = data.name;
      item.append(name);
    }
    previous = data.memberId;
    item.tabIndex = 0;
    const timestamp = document.createElement('time');
    timestamp.textContent = new Date(data.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    item.append(timestamp);
    const content = document.createElement('span');
    content.textContent = data.text;
    item.append(content);
    list.append(item);
    if (pinned) list.scrollTop = list.scrollHeight;
    else if (!historical) more.hidden = false;
    if (!historical && !document.hasFocus()) document.title = `(${++unread}) ${originalTitle}`;
  }

  window.addEventListener('focus', () => {
    unread = 0;
    document.title = originalTitle;
  });

  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    form.requestSubmit();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!socket.connected) return showMessage(error, 'Chat is reconnecting.');
    const text = input.value;
    input.value = '';
    showMessage(error, '');
    socket.timeout(3000).emit(events.chatSend, { text }, (failure, result) => {
      if (result?.ok) return;
      const messages = {
        empty: 'Enter a message.', too_long: 'Messages are limited to 1,000 characters.',
        rate_limited: 'You’re sending messages too quickly.',
      };
      showMessage(error, failure ? 'Message delivery timed out.' : messages[result?.error] ?? 'Message could not be sent.');
    });
  });

  socket.on(events.chatMessage, data => message(data));
  return {
    title(text) {
      originalTitle = text;
      document.title = unread ? '(' + unread + ') ' + text : text;
    },
    history(messages, memberId) {
      viewer = memberId;
      previous = null;
      more.hidden = true;
      seen.clear();
      list.replaceChildren();
      for (const data of messages) message(data, true);
      list.scrollTop = list.scrollHeight;
    },
  };
}
