import { safeFetch } from './net.js';

function parseAttrs(str) {
  const attrs = {};
  for (const m of str.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    attrs[m[1]] = m[2].replace(/^"|"$/g, '');
  }
  return attrs;
}

function parseByteRange(value) {
  const match = /^(\d+)(?:@(\d+))?$/.exec(value || '');
  if (!match) throw new Error('This stream has an invalid byte range.');
  return { length: Number(match[1]), offset: match[2] === undefined ? null : Number(match[2]) };
}

export function parsePlaylist(text, baseUrl) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') {
    if (/^\s*<(!doctype|html|\?xml|head|body)/i.test(text)) {
      throw new Error(
        'The playlist address returned a web page instead of a playlist. The link has probably expired or only works in the browser that opened it; paste the page address instead.'
      );
    }
    throw new Error('That is not a valid HLS playlist.');
  }
  const resolve = (u) => new URL(u, baseUrl).href;

  const pl = {
    isMaster: false,
    variants: [],
    audio: [],
    related: [], // audio, subtitle and I-frame playlists a master lists (parts of the same video)
    segments: [],
    durations: [],
    map: null,
    mapRange: null,
    segmentRanges: [],
    keys: [], // per segment: { url, iv } for AES-128, or null
    encryption: null, // an encryption method this tool can't decrypt itself (e.g. SAMPLE-AES)
    iframesOnly: false, // a "trick play" playlist of still frames, not the video itself
    endlist: false,
  };
  let sequence = 0; // EXT-X-MEDIA-SEQUENCE, for the default AES-128 IV
  let key = null;
  let pendingVariant = null;
  let pendingDuration = 0;
  let pendingRange = null;
  let previousRange = null;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pl.isMaster = true;
      pendingVariant = parseAttrs(line.slice(18));
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(line.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) pl.audio.push({ ...a, url: resolve(a.URI) });
      if (a.URI) pl.related.push(resolve(a.URI));
    } else if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      const a = parseAttrs(line.slice(26));
      if (a.URI) pl.related.push(resolve(a.URI));
    } else if (line === '#EXT-X-I-FRAMES-ONLY') {
      pl.iframesOnly = true;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      sequence = Number(line.slice(22)) || 0;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(line.slice(11));
      if (!a.METHOD || a.METHOD === 'NONE') key = null;
      // AES-128 with a plain key (KEYFORMAT absent or "identity"); key systems of DRM vendors are not decrypted.
      else if (a.METHOD === 'AES-128' && a.URI && (!a.KEYFORMAT || a.KEYFORMAT === 'identity')) {
        key = { url: /^data:/i.test(a.URI) ? a.URI : resolve(a.URI), iv: a.IV || null };
      } else pl.encryption = a.KEYFORMAT && a.KEYFORMAT !== 'identity' ? `${a.METHOD} (${a.KEYFORMAT})` : a.METHOD;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(line.slice(11));
      if (a.URI) pl.map = resolve(a.URI);
      if (a.BYTERANGE) {
        const range = parseByteRange(a.BYTERANGE);
        const start = range.offset ?? 0;
        pl.mapRange = { start, end: start + range.length - 1 };
      }
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = parseByteRange(line.slice(line.indexOf(':') + 1));
    } else if (line.startsWith('#EXTINF:')) {
      pendingDuration = parseFloat(line.slice(8)) || 0;
    } else if (line === '#EXT-X-ENDLIST') {
      pl.endlist = true;
    } else if (!line.startsWith('#')) {
      if (pendingVariant) {
        pl.variants.push({ ...pendingVariant, url: resolve(line) });
        pendingVariant = null;
      } else {
        const url = resolve(line);
        let range = null;
        if (pendingRange) {
          const start = pendingRange.offset ?? (previousRange?.url === url ? previousRange.end + 1 : 0);
          range = { start, end: start + pendingRange.length - 1 };
          previousRange = { url, end: range.end };
        } else {
          previousRange = null;
        }
        // AES-128: the IV is given, or else it is the segment's sequence number (16 bytes, big-endian).
        pl.keys.push(key ? { url: key.url, iv: key.iv || `0x${(sequence + pl.segments.length).toString(16).padStart(32, '0')}` } : null);
        pl.segments.push(url);
        pl.segmentRanges.push(range);
        pl.durations.push(pendingDuration);
        pendingDuration = 0;
        pendingRange = null;
      }
    }
  }
  return pl;
}

async function fetchPlaylist(url, referer, signal) {
  const res = await safeFetch(url, { referer, timeout: 20000, signal });
  if (!res.ok) throw new Error(`The playlist answered with HTTP ${res.status}.`);
  const text = (await res.text()).slice(0, 3_000_000);
  return parsePlaylist(text, res.url || url);
}

// Resolves a playlist URL into one video playlist and, if the stream keeps its audio
// separate, one audio playlist. Picks the highest-bandwidth variant of a master playlist,
// keeping to maxHeight (e.g. 1080) when given and the playlist states resolutions.
export async function resolveStream(url, referer, maxHeight = null, signal = undefined) {
  let pl = await fetchPlaylist(url, referer, signal);
  let audio = null;
  let aac = true; // assume AAC unless the master playlist says otherwise

  if (pl.isMaster) {
    if (!pl.variants.length) throw new Error('The playlist lists no video streams.');
    const height = (v) => Number(/x(\d+)$/.exec(v.RESOLUTION || '')?.[1]) || null;
    let variants = pl.variants;
    if (maxHeight) {
      const fit = variants.filter((v) => !height(v) || height(v) <= maxHeight);
      // Nothing small enough: take the smallest there is.
      variants = fit.length ? fit : [...variants].sort((a, b) => height(a) - height(b)).slice(0, 1);
    }
    const best = [...variants].sort((a, b) => Number(b.BANDWIDTH || 0) - Number(a.BANDWIDTH || 0))[0];
    if (best.CODECS) aac = /mp4a/i.test(best.CODECS);
    const group = best.AUDIO ? pl.audio.filter((a) => a['GROUP-ID'] === best.AUDIO) : [];
    const pick = group.find((a) => a.DEFAULT === 'YES') || group[0];
    const masterAudioUrl = pick?.url;
    pl = await fetchPlaylist(best.url, referer, signal);
    if (masterAudioUrl && masterAudioUrl !== best.url) audio = await fetchPlaylist(masterAudioUrl, referer, signal);
  }

  for (const p of [pl, audio].filter(Boolean)) {
    // AES-128 is decrypted while downloading; other schemes (SAMPLE-AES, DRM) go to yt-dlp.
    if (p.encryption) {
      throw new Error(`This stream is encrypted with ${p.encryption}, which this method can't decrypt.`);
    }
    if (!p.segments.length) throw new Error('The playlist has no video segments.');
  }
  return { video: pl, audio, aac };
}

// What a playlist offers, for the video picker: its qualities (with a size estimate from the
// bitrate and length), and whether audio comes separately. -> { qualities, duration, audioTracks }
export async function describeStream(url, referer) {
  const pl = await fetchPlaylist(url, referer);
  if (!pl.isMaster) {
    return { qualities: [], duration: pl.durations.reduce((a, b) => a + b, 0) || null, audioTracks: 0, encrypted: !!(pl.encryption || pl.keys.some(Boolean)) };
  }
  const height = (v) => Number(/x(\d+)$/.exec(v.RESOLUTION || '')?.[1]) || null;
  const best = [...pl.variants].sort((a, b) => Number(b.BANDWIDTH || 0) - Number(a.BANDWIDTH || 0))[0];
  let duration = null;
  if (best) {
    try {
      const v = await fetchPlaylist(best.url, referer);
      duration = v.durations.reduce((a, b) => a + b, 0) || null;
    } catch {
      /* sizes stay unknown */
    }
  }
  const seen = new Set();
  const qualities = pl.variants
    .map((v) => ({ height: height(v), bandwidth: Number(v.BANDWIDTH || v['AVERAGE-BANDWIDTH'] || 0) }))
    .sort((a, b) => (b.height || 0) - (a.height || 0) || b.bandwidth - a.bandwidth)
    .filter((q) => {
      const k = q.height || q.bandwidth;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .map((q) => ({ ...q, bytes: duration && q.bandwidth ? Math.round((q.bandwidth * duration) / 8) : null }));
  // For a preview frame: the smallest version that has video (FFmpeg given the master opens every
  // one, and the very smallest is sometimes audio only).
  const hasVideo = (v) => height(v) || /avc|hvc|hev|vp0?9|av01/i.test(v.CODECS || '');
  const smallest = [...pl.variants.filter(hasVideo), ...pl.variants.filter((v) => !hasVideo(v))]
    .sort((a, b) => (hasVideo(b) ? 1 : 0) - (hasVideo(a) ? 1 : 0) || Number(a.BANDWIDTH || 0) - Number(b.BANDWIDTH || 0))[0];
  return { qualities, duration, audioTracks: new Set(pl.audio.map((a) => a.url)).size, encrypted: false, frameUrl: smallest?.url || null };
}
