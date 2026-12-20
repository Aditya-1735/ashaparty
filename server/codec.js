import { setPriority } from 'node:os';

const hardware = ['h264_nvenc', 'h264_qsv', 'h264_amf'];
const probes = new Map();

export function classify(video) {
  if (video.codec_name === 'h264') {
    if (/10(le|be)$/.test(video.pix_fmt) || Number(video.bits_per_raw_sample) === 10) return 'h264_10bit';
    if (video.pix_fmt === 'yuv420p' && ['Baseline','Constrained Baseline','Main','High'].includes(video.profile)
      && Number(video.bits_per_raw_sample || 8) === 8) return 'h264_8bit';
  }
  return ['hevc','vp9','av1'].includes(video.codec_name) ? video.codec_name : 'other';
}

export function lowerPriority(pid) {
  if (!pid) return;
  try { setPriority(pid, 10); } catch { console.warn('Unable to lower encoder priority'); }
}

export async function encoderInfo(config, run, signal) {
  const key = JSON.stringify([config.ffmpeg, config.videoEncoder]);
  if (probes.has(key)) return probes.get(key);
  const inspect = async args => {
    try {
      return await run(config.ffmpeg, ['-nostdin', '-hide_banner', ...args], { capture: true, timeout: 15000, signal });
    } catch {
      signal.throwIfAborted();
      return null;
    }
  };
  const filters = await inspect(['-filters']);
  const info = { zscale: /\bzscale\b/.test(filters), encoder: 'libx264' };
  if (config.videoEncoder !== 'libx264') {
    const encoders = await inspect(['-encoders']);
    for (const name of hardware) {
      if (config.videoEncoder !== 'auto' && config.videoEncoder !== name) continue;
      if (!encoders?.includes(name)) continue;
      const result = await inspect(['-f','lavfi','-i','testsrc2=size=640x360:rate=25','-t','1',
        '-pix_fmt','yuv420p','-c:v',name,'-f','null','-']);
      if (result !== null) {
        info.encoder = name;
        break;
      }
    }
  }
  probes.set(key, info);
  return info;
}

export function encodeArgs(info, hdr, preset) {
  const args = ['-c:v', info.encoder, '-pix_fmt', 'yuv420p'];
  if (info.encoder === 'libx264') args.push('-preset', preset, '-crf', '20');
  if (hdr && info.zscale) args.push('-vf', 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p');
  return args;
}
