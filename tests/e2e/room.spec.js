import { createServer, connect } from 'node:net';
import { appendFile, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';
import { fixture, uploadFixture } from '../helpers/media.js';
import { createRoom } from '../helpers/http.js';
import { temporaryData, testServer } from '../helpers/server.js';

let app;
let source;
const cleanup = [];
const lifetime = { after: callback => cleanup.push(callback) };

test.beforeAll(async () => {
  source = await fixture(lifetime);
});

test.beforeEach(async () => {
  app = await testServer(lifetime);
});

test.afterAll(async () => {
  for (const close of cleanup.reverse()) await close();
});

test.afterEach(async ({ browser }) => {
  await Promise.all(browser.contexts().map(context => context.close()));
  await app.close();
});

const video = page => page.locator('#video');
const debugState = page => page.evaluate(() => window.__wt?.authState);
const connected = page => expect(page.locator('#connection')).toHaveText('Connected');
const ready = page => expect.poll(() => video(page).evaluate(element => element.readyState)).toBeGreaterThanOrEqual(3);
const paused = page => video(page).evaluate(element => element.paused);
const play = page => video(page).evaluate(element => element.play());
const pause = page => video(page).evaluate(element => element.pause());
const position = page => video(page).evaluate(element => element.currentTime);
const difference = async (a, b) => {
  const [left, right] = await Promise.all([position(a), position(b)]);
  return Math.abs(left - right);
};

async function visit(context, roomId, name, base = app.url) {
  const page = await context.newPage();
  expect((await page.goto(`${base}/room/${roomId}?debug=1`)).status()).toBe(200);
  const form = page.locator('#join');
  if (name) {
    await form.getByLabel('Name').fill(name);
    await form.getByLabel('Password').fill('room-password');
    await form.getByRole('button', { name: 'Join room' }).click();
  }
  await connected(page);
  return page;
}

async function browserRoom(browser, { blank = false, late = false, base = app.url, setupB } = {}) {
  const aContext = await browser.newContext();
  const bContext = await browser.newContext();
  const { roomId, cookie } = await createRoom(app.url);
  if (!blank) await uploadFixture(app.url, roomId, cookie, source);
  const [name, value] = cookie.split('=');
  await aContext.addCookies([{ name, value, url: app.url }]);
  if (setupB) await setupB(bContext);
  const a = await visit(aContext, roomId);
  const b = late ? null : await visit(bContext, roomId, 'Ria', base);
  return { aContext, bContext, a, b, roomId, cookie };
}

async function unlock(...pages) {
  await Promise.all(pages.map(async page => {
    await ready(page);
    await page.getByRole('button', { name: 'Click to join the movie' }).click();
  }));
}

async function latencyProxy(origin) {
  const target = new URL(origin);
  const connections = new Set();
  const server = createServer(client => {
    const upstream = connect(Number(target.port), target.hostname);
    connections.add(client);
    connections.add(upstream);
    const timers = new Set();
    function link(from, to) {
      from.on('data', data => {
        // Delay packets in parallel so a burst incurs one network delay.
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (!to.destroyed && !to.write(data)) from.pause();
        }, 150);
        timers.add(timer);
      });
      to.on('drain', () => from.resume());
      from.on('error', () => to.destroy());
      from.on('end', () => to.end());
      from.on('close', () => {
        connections.delete(from);
        for (const timer of timers) clearTimeout(timer);
        to.destroy();
      });
    }
    link(client, upstream);
    link(upstream, client);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => {
      for (const socket of connections) socket.destroy();
      server.close(resolve);
    }),
  };
}

test('upload and ready in both browsers', async ({ browser }) => {
  const aContext = await browser.newContext();
  const a = await aContext.newPage();
  expect((await a.goto(app.url)).status()).toBe(200);
  const create = a.locator('#create');
  await create.getByLabel('Name').fill('Maya');
  await create.getByLabel('Password').fill('room-password');
  await create.getByRole('button', { name: 'Create room' }).click();
  await a.waitForURL('**/room/*');
  const roomId = new URL(a.url()).pathname.split('/').at(-1);
  const b = await visit(await browser.newContext(), roomId, 'Ria');
  let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; });
  await a.route('**/upload/*', async route => {
    if (route.request().method() === 'PATCH') await blocked;
    await route.continue();
  });
  try {
    await a.locator('#movie-file').setInputFiles(source);
    await expect(b.locator('#movie-note')).toHaveText('Uploading movie…');
    await expect(b.locator('#movie-progress')).toBeVisible();
  } finally {
    unblock();
  }
  await Promise.all([ready(a), ready(b)]);
});

test('play sync is within 0.3 seconds after three seconds', async ({ browser }) => {
  const { a, b } = await browserRoom(browser);
  await unlock(a, b);
  await play(a);
  await expect.poll(() => position(a), { intervals: [100], timeout: 5000 }).toBeGreaterThanOrEqual(3);
  expect(await difference(a, b)).toBeLessThan(0.3);
});

test('seek sync is within 0.3 seconds within two seconds', async ({ browser }) => {
  const { a, b } = await browserRoom(browser);
  await unlock(a, b);
  await play(a);
  await expect.poll(() => paused(b)).toBe(false);
  await video(b).evaluate(element => { element.currentTime = 20; });
  await expect.poll(() => position(a), { timeout: 2000 }).toBeGreaterThanOrEqual(19.7);
  await expect.poll(() => difference(a, b), { timeout: 2000 }).toBeLessThan(0.3);
});

test('high latency stays within the drift targets', async ({ browser }) => {
  const proxy = await latencyProxy(app.url);
  try {
    const { a, b } = await browserRoom(browser, { base: proxy.url });
    await unlock(a, b);
    await expect.poll(() => b.evaluate(() => window.__wt.rttMs)).toBeGreaterThanOrEqual(290);
    await play(a);
    await expect.poll(() => paused(b)).toBe(false);
    await pause(a);
    await expect.poll(() => paused(b)).toBe(true);
    await play(a);
    await expect.poll(() => paused(b)).toBe(false);
    await expect.poll(() => difference(a, b), { timeout: 5000 }).toBeLessThan(0.3);
    const from = await b.evaluate(() => window.__wt.drift.length);
    await expect.poll(() => b.evaluate(() => window.__wt.drift.length), { timeout: 12_000 }).toBeGreaterThanOrEqual(from + 20);
    const values = await b.evaluate(from => window.__wt.drift.slice(from, from + 20).map(Math.abs).sort((a, b) => a - b), from);
    expect((values[9] + values[10]) / 2).toBeLessThan(0.15);
  } finally {
    await proxy.close();
  }
});

test('a stalled late join holds the room and both viewers resume', async ({ browser }) => {
  const { a, bContext, roomId } = await browserRoom(browser, { late: true });
  await unlock(a);
  await play(a);
  await expect.poll(() => position(a)).toBeGreaterThan(0.2);
  let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; });
  await bContext.route('**/media/**/movie.mp4*', async route => {
    await blocked;
    await route.continue();
  });
  let b;
  try {
    b = await visit(bContext, roomId, 'Ria');
    await expect.poll(async () => (await debugState(a))?.hold).toBe('buffering');
    await expect(a.locator('#buffering')).toHaveText('Waiting for Ria…');
  } finally {
    unblock();
  }
  await unlock(b);
  await expect.poll(() => paused(b)).toBe(false);
  await expect.poll(() => paused(a)).toBe(false);
  expect(await difference(a, b)).toBeLessThan(1);
});

test('a disconnected viewer resynchronizes on reconnect', async ({ browser }) => {
  let serverSocket;
  const { a, b, bContext } = await browserRoom(browser, {
    setupB: context => context.routeWebSocket('**/socket.io/**', webSocket => {
      serverSocket = webSocket.connectToServer();
    }),
  });
  await unlock(a, b);
  await play(a);
  await expect.poll(() => paused(b)).toBe(false);
  await bContext.setOffline(true);
  await serverSocket.close();
  const offlineAt = performance.now();
  await expect(b.locator('#connection')).toHaveText('Reconnecting…');
  await video(a).evaluate(element => { element.currentTime = 15; });
  await expect.poll(() => performance.now() - offlineAt, { intervals: [100], timeout: 4000 }).toBeGreaterThanOrEqual(3000);
  await bContext.setOffline(false);
  await connected(b);
  await expect.poll(() => difference(a, b), { timeout: 5000 }).toBeLessThan(0.3);
});

test('chat renders text literally and shows the rate limit', async ({ browser }) => {
  const { a, b } = await browserRoom(browser, { blank: true });
  const text = '<img src=x onerror=alert(1)>';
  let dialogs = 0;
  b.on('dialog', async dialog => { dialogs++; await dialog.dismiss(); });
  async function send(page, message) {
    await page.locator('#chat-input').fill(message);
    await page.locator('#chat-input').press('Enter');
  }
  await send(a, text);
  await expect(b.locator('#chat-messages').getByText(text)).toBeVisible();
  expect(dialogs).toBe(0);
  await send(b, 'Reply');
  await expect(a.locator('#chat-messages').getByText('Reply')).toBeVisible();
  for (let index = 0; index < 5; index++) await send(a, `Message ${index}`);
  await expect(a.locator('#chat-error')).toHaveText('You’re sending messages too quickly.');
});

test('reloading midway through a large upload resumes its committed offset', async ({ browser }) => {
  const { a, roomId, cookie } = await browserRoom(browser, { blank: true, late: true });
  const movie = await fixture(lifetime, 'large');
  const chunk = 16 * 1024 ** 2;
  let midway;
  const reached = new Promise(resolve => { midway = resolve; });
  const path = '**/upload/*';
  const block = async route => {
    const request = route.request();
    if (request.method() === 'PATCH' && request.headers()['upload-offset'] === String(chunk * 2)) {
      midway(request.url());
      return;
    }
    await route.continue();
  };
  await a.route(path, block);
  a.on('dialog', dialog => dialog.accept());
  await a.locator('#movie-file').setInputFiles(movie);
  const uploadUrl = await reached;
  const status = await fetch(uploadUrl, { headers: { cookie } });
  const { offset, sizeBytes } = await status.json();
  expect(offset).toBe(chunk * 2);
  expect(sizeBytes).toBeGreaterThan(chunk * 4);
  await a.reload();
  await a.unroute(path, block);
  await connected(a);
  const resumed = a.waitForRequest(request => request.url() === uploadUrl && request.method() === 'PATCH');
  await a.locator('#movie-file').setInputFiles(movie);
  expect((await resumed).headers()['upload-offset']).toBe(String(offset));
  await ready(a);
  expect(new URL(a.url()).pathname).toBe(`/room/${roomId}`);
});

test('two viewers play separate local files in sync', async ({ browser }) => {
  const { a, b } = await browserRoom(browser, { blank: true });
  const chooser = a.waitForEvent('filechooser');
  await a.getByRole('button', { name: 'Use my own file' }).click();
  await (await chooser).setFiles(source);
  await expect(b.locator('#movie-title')).toHaveText('Local copy: source.mp4');
  const other = b.waitForEvent('filechooser');
  await b.getByRole('button', { name: 'Choose local copy' }).click();
  await (await other).setFiles(source);
  await unlock(a, b);
  expect(await video(a).evaluate(element => element.currentSrc)).toMatch(/^blob:/);
  expect(await video(b).evaluate(element => element.currentSrc)).toMatch(/^blob:/);
  await play(a);
  await expect.poll(() => paused(b)).toBe(false);
  await expect.poll(() => difference(a, b)).toBeLessThan(0.3);
});

test('a different size warns before loading a mismatched local copy', async ({ browser }) => {
  const { a, b } = await browserRoom(browser, { blank: true });
  const mismatch = join(await temporaryData(lifetime), 'different.mp4');
  await copyFile(source, mismatch);
  await appendFile(mismatch, Buffer.from([0, 0, 0, 8, 102, 114, 101, 101]));
  const initial = a.waitForEvent('filechooser');
  await a.getByRole('button', { name: 'Use my own file' }).click();
  await (await initial).setFiles(source);
  const picker = b.waitForEvent('filechooser');
  await b.getByRole('button', { name: 'Choose local copy' }).click();
  await (await picker).setFiles(mismatch);
  await expect(b.locator('#local-warning')).toHaveText('This looks like a different file, so sync may be off');
  expect(await video(b).evaluate(element => element.currentSrc)).toBe('');
  await b.getByRole('button', { name: 'Use anyway' }).click();
  await ready(b);
  expect(await video(b).evaluate(element => element.currentSrc)).toMatch(/^blob:/);
});

test('host lock updates guests live and Cancel preserves the movie', async ({ browser }) => {
  const { a, b } = await browserRoom(browser);
  await ready(a);
  const source = await video(a).getAttribute('src');
  for (const button of ['remove-movie', 'set-local', 'upload-movie']) {
    await a.locator('#' + button).click();
    const dialog = a.getByRole('dialog');
    await expect(dialog).toContainText('everyone');
    await dialog.getByText('Cancel').click();
    await expect(video(a)).toHaveAttribute('src', source);
  }
  await a.locator('#host-lock').check();
  await expect(b.locator('#remove-movie')).toBeDisabled();
  await expect(b.locator('#host-lock')).toBeHidden();
  await a.locator('#host-lock').uncheck();
  await expect(b.locator('#remove-movie')).toBeEnabled();
});

test('custom playback, seek release and fullscreen chat', async ({ browser }) => {
  const { a, b } = await browserRoom(browser);
  await unlock(a, b);
  await a.locator('#play-toggle').click();
  await expect.poll(() => paused(b)).toBe(false);
  await expect.poll(() => difference(a, b)).toBeLessThan(0.3);
  const slider = await a.locator('#seek').boundingBox();
  await a.mouse.move(slider.x + slider.width * 0.65, slider.y + slider.height / 2);
  await a.mouse.down();
  expect(await position(a)).toBeLessThan(10);
  await a.mouse.up();
  await expect.poll(() => position(b)).toBeGreaterThan(15);
  await expect.poll(() => difference(a, b)).toBeLessThan(0.3);
  await a.locator('#fullscreen').click();
  const full = () => a.evaluate(() => document.fullscreenElement === document.querySelector('.room-layout'));
  await expect.poll(full).toBe(true);
  await expect(a.locator('.sidebar')).toBeHidden();
  await a.keyboard.press('c');
  await a.locator('#chat-input').pressSequentially('fmc');
  expect(await full()).toBe(true);
  expect(await video(a).evaluate(el => el.muted)).toBe(false);
  await a.locator('#chat-input').press('Enter');
  await expect(b.locator('#chat-messages')).toContainText('fmc');
  await a.locator('#chat-toggle').click();
  await b.locator('#chat-input').fill('A reply');
  await b.locator('#chat-input').press('Enter');
  await expect(a.locator('#chat-toast')).toContainText('A reply');
  await a.keyboard.press('Escape');
  await expect.poll(full).toBe(false);
});

test('start page supports keyboard invites, reduced motion and a strict CSP', async ({ page }) => {
  const errors = [];
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    window.violations = [];
    document.addEventListener('securitypolicyviolation', event => window.violations.push(event.violatedDirective));
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
  });
  await page.goto(app.url);
  await page.getByLabel('Room code').fill('ABCD2345');
  await page.getByLabel('Room code').press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.locator('#invite-link')).toHaveValue(app.url + '/room/ABCD2345');
  expect(await page.locator('#copy-code').evaluate(el => getComputedStyle(el).transitionDuration)).toBe('0s');
  expect(await page.evaluate(() => window.violations)).toEqual([]);
  expect(errors).toEqual([]);
});

test('start page has no serious accessibility findings', async ({ browser }) => {
  // Axe injects its own styles. Exercise the production CSP separately above.
  const context = await browser.newContext({ bypassCSP: true });
  const page = await context.newPage();
  await page.goto(app.url);
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.filter(item => ['critical', 'serious'].includes(item.impact))).toEqual([]);
});

test('invite fallback selects the read-only room link', async ({ browser }) => {
  const { a, roomId } = await browserRoom(browser, { blank: true, late: true });
  await a.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await a.locator('#copy-invite').click();
  const field = a.locator('#invite-link');
  await expect(field).toBeFocused();
  await expect(field).toHaveJSProperty('readOnly', true);
  expect(await field.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)))
    .toBe(`${app.url}/room/${roomId}`);
});

test('room design across movie states', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, bypassCSP: true });
  const { roomId, cookie } = await createRoom(app.url);
  const [name, value] = cookie.split('=');
  await context.addCookies([{ name, value, url: app.url }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  // Hold the following events so even fast machines can inspect each intermediate state.
  let hold;
  let socket;
  let waiting = false;
  const pending = [];
  await page.routeWebSocket('**/socket.io/**', ws => {
    socket = ws;
    ws.connectToServer().onMessage(message => {
      if (waiting) pending.push(message);
      else {
        ws.send(message);
        if (hold && String(message).includes('"status":"' + hold + '"')) waiting = true;
      }
    });
  });
  function resume(next) {
    waiting = false;
    hold = next;
    for (const message of pending.splice(0)) {
      if (waiting) pending.push(message);
      else {
        socket.send(message);
        if (next && String(message).includes('"status":"' + next + '"')) waiting = true;
      }
    }
  }
  async function check(state, label = state) {
    await expect(page.locator('#movie-panel')).toHaveAttribute('data-state', state);
    await page.evaluate(() => document.fonts.ready);
    if (process.env.SAVE_DESIGN) {
      await page.waitForTimeout(650);
      await page.screenshot({ path: 'docs/design/' + label + '.png' });
    }
    const { violations } = await new AxeBuilder({ page }).analyze();
    expect.soft(violations.filter(v => ['critical','serious'].includes(v.impact))
      .map(v => [v.id, v.nodes.map(n => n.target)]), label).toEqual([]);
  }
  await page.goto(app.url + '/room/' + roomId);
  await connected(page);
  const other = await visit(await browser.newContext(), roomId, 'Ria');
  for (const [sender, text] of [[other,'Ready for movie night?'],[page,'Just grabbing popcorn.'],[page,'Give me a minute.']]) {
    await sender.locator('#chat-input').fill(text);
    await sender.locator('#chat-input').press('Enter');
    await expect(page.locator('#chat-messages')).toContainText(text);
  }
  await check('empty');
  await page.locator('#host-lock').check();
  await check('empty', 'host-only');
  await page.locator('#host-lock').uncheck();
  hold = 'uploading';
  await uploadFixture(app.url, roomId, cookie, await fixture(lifetime, 'dual'));
  await check('uploading');
  resume('processing');
  await check('processing');
  resume();
  await check('awaiting_choice', 'audio-choice');
  await page.locator('#audio-form button').click();
  await ready(page);
  await check('ready', 'ready-paused');
  await unlock(page, other);
  await page.locator('#play-toggle').click();
  await expect(page.locator('body')).toHaveClass(/dim/, { timeout: 9000 });
  await check('ready', 'ready-playing');
  await page.locator('#fullscreen').click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
  await expect(page.locator('.sidebar')).toBeHidden();
  await page.keyboard.press('c');
  await expect(page.locator('.sidebar')).toBeVisible();
  await check('ready', 'fullscreen');
  await page.evaluate(() => document.exitFullscreen());
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('#glow')).toBeHidden();
  await page.locator('#remove-movie').click();
  await page.locator('[value=confirm]').click();
  await expect(page.locator('#movie-panel')).toHaveAttribute('data-state','empty');
  await page.locator('#movie-file').setInputFiles({ name: 'broken.mp4', mimeType: 'video/mp4', buffer: Buffer.from('invalid') });
  await check('failed');
  await socket.close();
  await expect(page.locator('#connection')).toContainText('Reconnecting');
  if (process.env.SAVE_DESIGN) await page.screenshot({ path: 'docs/design/reconnecting.png', animations: 'disabled' });
  expect(errors).toEqual([]);
});

test('ambient glow stays within two percentage points of dropped frames over 30 seconds', async ({ browser }) => {
  const { a, b } = await browserRoom(browser);
  const errors = [];
  for (const page of [a,b]) {
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.evaluate(() => {
      window.violations = [];
      document.addEventListener('securitypolicyviolation', e => window.violations.push(e.violatedDirective));
    });
  }
  await unlock(a,b);
  await b.locator('#ambient').click();
  await expect(b.locator('#glow')).toBeHidden();
  await expect(a.locator('#glow')).toBeVisible();
  await play(a);
  await expect.poll(() => paused(b)).toBe(false);
  await a.waitForTimeout(30000);
  const [on, off] = await Promise.all([a,b].map(async page => {
    expect(await page.evaluate(() => window.violations)).toEqual([]);
    return video(page).evaluate(el => {
      const { droppedVideoFrames, totalVideoFrames } = el.getVideoPlaybackQuality();
      return { frames: totalVideoFrames, share: droppedVideoFrames / totalVideoFrames };
    });
  }));
  console.log({ on, off });
  expect(Math.min(on.frames, off.frames)).toBeGreaterThan(700);
  expect(on.share - off.share).toBeLessThanOrEqual(.02);
  expect(errors).toEqual([]);
});
test('codec choices reflect each connected browser', async ({ browser }) => {
  const { a, b, roomId, cookie } = await browserRoom(browser, { blank: true });
  for (const [page, supported] of [[a,true],[b,false]]) {
    await page.addInitScript(value => {
      Object.defineProperty(navigator, 'mediaCapabilities', { value: { decodingInfo: async () => ({ supported: value }) } });
    }, supported);
    await page.reload();
    await connected(page);
  }
  await uploadFixture(app.url, roomId, cookie, await fixture(lifetime, 'hevc'));
  await expect(a.locator('#support')).toContainText('You: supported', { timeout: 30000 });
  await expect(a.locator('#support')).toContainText('Ria: not supported');
  await expect(b.locator('#codec-warning')).toContainText('no support');
});

test('a pause cancels a countdown and both viewers start together on the next one', async ({ browser }) => {
  const { a,b } = await browserRoom(browser);
  await unlock(a,b);
  await a.locator('#start-count').click();
  await expect(b.locator('#countdown')).toBeVisible();
  await b.locator('#play-toggle').click();
  await expect(a.locator('#countdown')).toBeHidden();
  await a.waitForTimeout(3100);
  for (const page of [a,b]) {
    expect(await paused(page)).toBe(true);
    await video(page).evaluate(v => v.addEventListener('playing', () => { window.started = Date.now(); }, { once: true }));
  }
  await a.locator('#start-count').click();
  await expect(b.locator('#countdown')).toHaveText('3');
  await expect.poll(() => paused(b)).toBe(false);
  await expect.poll(() => paused(a)).toBe(false);
  const starts = await Promise.all([a,b].map(page => page.evaluate(() => window.started)));
  expect(Math.abs(starts[0] - starts[1])).toBeLessThan(300);
  expect(Math.abs(starts[0] - (await debugState(a)).at)).toBeLessThan(300);
  await a.locator('#reaction-picker button').first().click();
  await expect(b.locator('#reactions span')).toBeVisible();
  await expect(b.locator('#reactions span')).toHaveCount(0);
});
