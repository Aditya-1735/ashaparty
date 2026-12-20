const codecs = {
  h264_8bit: 'avc1.640028', h264_10bit: 'avc1.6E0028', hevc: 'hvc1.1.6.L120.B0',
  vp9: 'vp09.00.40.08', av1: 'av01.0.08M.08',
};

async function support(codec) {
  const contentType = 'video/mp4; codecs="' + codec + '"';
  try {
    const result = await navigator.mediaCapabilities.decodingInfo({
      type: 'file', video: { contentType, width: 1920, height: 1080, bitrate: 5000000, framerate: 24 },
    });
    if (typeof result.supported === 'boolean') return result.supported;
  } catch { /* Older browsers may only expose canPlayType. */ }
  try {
    const answer = document.createElement('video').canPlayType(contentType);
    return answer === 'maybe' ? null : answer === 'probably';
  } catch { return null; }
}

export async function capabilities() {
  const values = await Promise.all(Object.entries(codecs).map(async ([name, codec]) => [name, await support(codec)]));
  return Object.fromEntries(values.filter(([key]) => key !== 'h264_8bit'));
}
