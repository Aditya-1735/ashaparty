import { events, reactions } from '/shared/protocol.js';

export function party(socket) {
  const get = id => document.getElementById(id);
  const sound = get('sound');
  const notices = get('notices');
  let audio;
  function enable() {
    if (!sound.checked || !window.AudioContext) return;
    audio ??= new AudioContext();
    if (audio.state === 'suspended') audio.resume().catch(() => {});
  }
  function settings() {
    get('chat-messages').classList.toggle('quiet', !notices.checked);
    try {
      localStorage.setItem('chatSound', String(sound.checked));
      localStorage.setItem('playNotices', String(notices.checked));
    } catch { /* Session preferences only. */ }
  }
  try {
    sound.checked = localStorage.getItem('chatSound') === 'true';
    notices.checked = localStorage.getItem('playNotices') !== 'false';
  } catch { /* Use the defaults. */ }
  settings();
  document.addEventListener('pointerdown', enable);
  document.addEventListener('keydown', enable);
  sound.onchange = () => { settings(); enable(); };
  notices.onchange = settings;
  get('reaction-picker').replaceChildren(...reactions.map(emoji => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = emoji;
    button.onclick = () => {
      if (socket.connected) socket.emit(events.reactionSend, { emoji }, () => {});
    };
    return button;
  }));
  socket.on(events.reactionShow, ({ emoji }) => {
    const icon = document.createElement('span');
    icon.textContent = emoji;
    icon.style.setProperty('left', 10 + Math.random() * 75 + '%');
    get('reactions').append(icon);
    setTimeout(() => icon.remove(), 2000);
  });
  return () => {
    if (!sound.checked || audio?.state !== 'running') return;
    const tone = audio.createOscillator();
    const gain = audio.createGain();
    tone.connect(gain).connect(audio.destination);
    tone.frequency.value = 659;
    gain.gain.setValueAtTime(.045, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(.0001, audio.currentTime + .18);
    tone.start();
    tone.stop(audio.currentTime + .19);
  };
}
