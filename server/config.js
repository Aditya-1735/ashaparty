import { resolve } from 'node:path';

/** @param {NodeJS.ProcessEnv} env */
export function readConfig(env = process.env) {
  function integer(key, fallback, min, max = Number.MAX_SAFE_INTEGER) {
    const raw = env[key] ?? String(fallback);
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${key} must be an integer from ${min} to ${max}`);
    }
    return value;
  }

  function nonempty(key, fallback) {
    const value = env[key] ?? fallback;
    if (!value.trim()) throw new Error(`${key} must not be empty`);
    return value;
  }

  const publicUrl = env.PUBLIC_URL || '';
  if (publicUrl) {
    const url = URL.parse(publicUrl);
    if (!url || publicUrl !== publicUrl.trim() || !['http:', 'https:'].includes(url.protocol)
      || url.username || url.password) {
      throw new Error('PUBLIC_URL must be an HTTP or HTTPS URL without credentials');
    }
  }
  const logLevel = env.LOG_LEVEL ?? 'info';
  const videoEncoder = env.VIDEO_ENCODER ?? 'auto';
  const transcodePreset = env.TRANSCODE_PRESET ?? 'veryfast';
  if (!['auto','libx264','h264_nvenc','h264_qsv','h264_amf'].includes(videoEncoder)) throw new Error('Invalid VIDEO_ENCODER');
  if (!['ultrafast','superfast','veryfast','faster','fast','medium','slow','slower','veryslow','placebo'].includes(transcodePreset)) throw new Error('Invalid TRANSCODE_PRESET');
  if (!['error', 'warn', 'info', 'debug'].includes(logLevel)) {
    throw new Error('LOG_LEVEL must be error, warn, info or debug');
  }
  const cookieSecret = env.COOKIE_SECRET || '';
  const appName = nonempty('APP_NAME', 'Watch Together').trim();
  if (/\p{Cc}/u.test(appName) || [...appName].length > 80) {
    throw new Error('APP_NAME must be at most 80 printable characters');
  }
  if (cookieSecret && Buffer.byteLength(cookieSecret) < 32) {
    throw new Error('COOKIE_SECRET must be at least 32 bytes when set');
  }

  return {
    appName,
    videoEncoder, transcodePreset,
    port: integer('PORT', 3000, 0, 65535),
    host: nonempty('HOST', '0.0.0.0'),
    dataDir: resolve(nonempty('DATA_DIR', './data')),
    publicUrl,
    cookieSecret,
    maxUploadBytes: integer('MAX_UPLOAD_GB', 20, 1, 8_388_607) * 1024 ** 3,
    chunkBytes: integer('UPLOAD_CHUNK_MB', 16, 1, 32) * 1024 ** 2,
    maxMembers: integer('MAX_MEMBERS', 4, 1),
    roomTtlMs: integer('ROOM_TTL_DAYS', 14, 1, Math.floor(Number.MAX_SAFE_INTEGER / 86400000)) * 86400000,
    ffmpeg: nonempty('FFMPEG_PATH', 'ffmpeg'),
    ffprobe: nonempty('FFPROBE_PATH', 'ffprobe'),
    audioChannels: integer('AUDIO_CHANNELS', 2, 1, 64),
    holdTimeoutMs: integer('HOLD_TIMEOUT_SEC', 20, 1, 2_147_483) * 1000,
    trustProxy: integer('TRUST_PROXY', 0, 0, 1) === 1,
    logLevel,
  };
}
