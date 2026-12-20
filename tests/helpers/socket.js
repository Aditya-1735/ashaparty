import { io } from 'socket.io-client';
import { events } from '../../shared/protocol.js';
import { json, password } from './http.js';

export function event(socket, name, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(name, receive);
      reject(new Error(`Timed out waiting for ${name}`));
    }, 3000);
    function receive(value) {
      if (!predicate(value)) return;
      clearTimeout(timer);
      socket.off(name, receive);
      resolve(value);
    }
    socket.on(name, receive);
  });
}

export function socketFor(t, url, roomId, cookie, origin = url, headers = {}) {
  const socket = io(url, {
    autoConnect: false, reconnection: false, transports: ['websocket'],
    auth: { roomId }, extraHeaders: { cookie, Origin: origin, ...headers },
  });
  t.after(() => socket.disconnect());
  return socket;
}

export async function connect(t, url, roomId, cookie) {
  const socket = socketFor(t, url, roomId, cookie);
  const initialized = event(socket, events.roomInit);
  socket.connect();
  return { socket, init: await initialized };
}

export async function joinRoom(url, roomId, name = 'Maya') {
  const result = await fetch(`${url}/api/rooms/${roomId}/join`, json({ name, password }));
  if (!result.ok) throw new Error(`Join returned ${result.status}`);
  return result.headers.get('set-cookie').split(';')[0];
}
