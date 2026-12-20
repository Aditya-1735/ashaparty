const get = id => document.getElementById(id);
const video = get('video');
const poster = get('poster');
const backdrop = get('backdrop');
const glow = get('glow');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const lights = get('lights');
const ambient = get('ambient');
let currentSource;
let timer;
let idle;

function illuminate() {
  clearTimeout(idle);
  const auto = lights.value === 'Auto';
  document.body.classList.toggle('dim', lights.value === 'Always dim' && !video.paused);
  if (auto && !video.paused && !document.activeElement.closest('.chat')) {
    idle = setTimeout(() => document.body.classList.add('dim'), 5000);
  }
}
function draw() {
  if (video.readyState >= 2) glow.getContext('2d').drawImage(video, 0, 0, 32, 18);
}
function atmosphere() {
  clearInterval(timer);
  glow.hidden = motion.matches || document.hidden || Boolean(document.fullscreenElement || document.webkitFullscreenElement)
    || ambient.getAttribute('aria-pressed') !== 'true' || !currentSource;
  if (!glow.hidden) {
    draw();
    if (!video.paused) timer = setInterval(draw, 250);
  }
}

for (const event of ['pointermove', 'focusin', 'keydown']) document.addEventListener(event, illuminate);
lights.addEventListener('change', illuminate);
ambient.addEventListener('click', () => {
  ambient.setAttribute('aria-pressed', String(ambient.getAttribute('aria-pressed') !== 'true'));
  atmosphere();
});
for (const event of ['visibilitychange', 'fullscreenchange', 'webkitfullscreenchange']) {
  document.addEventListener(event, atmosphere);
}
motion.addEventListener('change', atmosphere);
for (const event of ['playing', 'pause', 'seeked', 'loadeddata']) {
  video.addEventListener(event, () => {
    illuminate();
    atmosphere();
  });
}
poster.onload = () => {
  backdrop.getContext('2d').drawImage(poster, 0, 0, 160, 90);
  poster.hidden = false;
  backdrop.hidden = false;
};

function setPoster(url) {
  poster.src = url;
  video.poster = url;
}
function localPoster(source) {
  const probe = document.createElement('video');
  probe.muted = true;
  probe.onloadedmetadata = () => { probe.currentTime = probe.duration / 10; };
  probe.onseeked = () => {
    if (source !== currentSource || !probe.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(1280, probe.videoWidth);
    canvas.height = canvas.width * probe.videoHeight / probe.videoWidth;
    canvas.getContext('2d').drawImage(probe, 0, 0, canvas.width, canvas.height);
    setPoster(canvas.toDataURL('image/jpeg', 0.85));
    probe.removeAttribute('src');
    probe.load();
  };
  probe.src = source;
}

export function stage(movie, source, id) {
  const title = movie?.originalName.replace(/\.[^.]+$/, '').replace(/\[[^\]]*\]/g, '')
    .replace(/[._\s]+/g, ' ').trim() || movie?.originalName;
  get('showing').hidden = !source;
  get('feature').textContent = title || '';
  const chips = [];
  if (movie?.durationSec) {
    const minutes = Math.ceil(movie.durationSec / 60);
    chips.push((minutes >= 60 ? Math.floor(minutes / 60) + 'h ' : '') + minutes % 60 + 'm');
  }
  if (movie?.height) chips.push(movie.height + 'p');
  if (movie?.videoCodec) chips.push(movie.videoCodec.toUpperCase());
  if (movie?.bitrateKbps) chips.push((movie.bitrateKbps / 1000).toFixed(1) + ' Mbps');
  get('metadata').replaceChildren(...chips.map(text => {
    const chip = document.createElement('span');
    chip.textContent = text;
    return chip;
  }));
  if (source !== currentSource) {
    currentSource = source;
    poster.hidden = backdrop.hidden = true;
    poster.removeAttribute('src');
    video.removeAttribute('poster');
    glow.getContext('2d').clearRect(0, 0, 32, 18);
    if (source && movie.kind === 'local') localPoster(source);
    else if (source && movie.hasPoster) setPoster('/media/' + id + '/poster.jpg');
    atmosphere();
    illuminate();
  }
  return 'Room ' + id + (source ? ' · Now showing: ' + title : '') + ' · ' + document.querySelector('.wordmark').textContent;
}
