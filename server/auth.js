import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseCookie, stringifySetCookie } from 'cookie';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { displayName } from '../shared/protocol.js';

const derive = promisify(scrypt);
const scryptParams = { N: 16384, r: 8, p: 1 };
const maxAge = 30 * 86400;

/** @param {string} password */
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt, 64, scryptParams);
  return `${salt.toString('base64')}:${key.toString('base64')}`;
}

/** @param {string} password @param {string} hash */
export async function checkPassword(password, hash) {
  const [salt, key] = hash.split(':').map(field => Buffer.from(field, 'base64'));
  return timingSafeEqual(key, await derive(password, salt, 64, scryptParams));
}

/** @param {ReturnType<import('./config.js').readConfig>} config */
export async function createAuth(config) {
  const path = join(config.dataDir, 'secret');
  let secret = config.cookieSecret ? Buffer.from(config.cookieSecret) : null;
  if (!secret) {
    try {
      await writeFile(path, randomBytes(32), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    secret = await readFile(path);
    if (secret.length !== 32) throw new Error('DATA_DIR/secret must contain 32 bytes');
  }

  const sign = payload => createHmac('sha256', secret).update(payload).digest();

  return {
    /** @param {string} roomId @param {string} name */
    issue(roomId, name) {
      const memberId = randomBytes(16).toString('hex');
      const exp = Date.now() + maxAge * 1000;
      const payload = Buffer.from(JSON.stringify({ roomId, memberId, name, exp })).toString('base64url');
      const value = `${payload}.${sign(payload).toString('base64url')}`;
      const cookie = stringifySetCookie({
        name: `wt_${roomId}`, value, httpOnly: true, sameSite: 'lax', path: '/', maxAge,
        secure: config.publicUrl.toLowerCase().startsWith('https:'),
      });
      return { memberId, cookie };
    },

    /** @param {string | undefined} header @param {string} roomId */
    verify(header, roomId) {
      const value = parseCookie(header ?? '')[`wt_${roomId}`];
      if (!value || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(value)) return null;
      const [payload, signature] = value.split('.');
      const signatureBytes = Buffer.from(signature, 'base64url');
      if (signatureBytes.toString('base64url') !== signature
        || !timingSafeEqual(signatureBytes, sign(payload))) return null;

      try {
        const member = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (member.roomId === roomId && typeof member.memberId === 'string' && /^[a-f0-9]{32}$/.test(member.memberId)
          && typeof member.name === 'string' && displayName(member.name) === member.name
          && Number.isSafeInteger(member.exp) && member.exp > Date.now()) return member;
      } catch {
        return null;
      }
      return null;
    },
  };
}

const rateLimitOptions = {
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: { code: 'rate_limited', message: 'Too many attempts. Try again later.' } },
};

export function roomRateLimiters() {
  return {
    create: rateLimit({
      ...rateLimitOptions,
      windowMs: 3600_000,
      keyGenerator: req => ipKeyGenerator(req.ip, false),
    }),
    join: rateLimit({
      ...rateLimitOptions,
      windowMs: 60_000,
      keyGenerator: req => `${ipKeyGenerator(req.ip, false)}|${req.params.id}`,
    }),
  };
}
