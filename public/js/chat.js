import { events } from '/shared/protocol.js';
import { showMessage } from './api.js';

export function createChat(socket) {
  const list = document.querySelector('#chat-messages');
  const form = document.querySelector('#chat-form');
  const input = document.querySelector('#chat-input');
  const error = document.querySelector('#chat-error');
  const originalTitle = document.title;
  let unread = 0;
  const seen = new Set();

  function message(data, historical = false) {
    if (seen.has(data.id)) return;
    seen.add(data.id);
    const pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 32;
    const item = document.createElement('li');
    item.className = `chat-${data.kind}`;
    if (data.kind === 'user') {
      const name = document.createElement('strong');
      name.textContent = data.name;
      item.append(name);
    }
    const content = document.createElement('span');
    content.textContent = data.text;
    item.append(content);
    list.append(item);
    if (pinned) list.scrollTop = list.scrollHeight;
    if (!historical && document.hidden) document.title = `(${++unread}) ${originalTitle}`;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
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
    history(messages) {
      seen.clear();
      list.replaceChildren();
      for (const data of messages) message(data, true);
      list.scrollTop = list.scrollHeight;
    },
  };
}
