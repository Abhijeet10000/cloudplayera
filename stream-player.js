/**
 * CloudPlayer Streaming Engine (stream-player.js)
 * ---------------------------------------------------------------------------
 * Zero-server, zero-full-download HTTP Range playback engine powered by
 * Mediabunny (pure JS demuxer + WebCodecs video + Web Audio) and
 * @mediabunny/ac3 (WASM Dolby Digital / Dolby Digital Plus decoder).
 *
 * Solves two limits of standard HTML5 <video> + FFmpeg.wasm:
 *   1. Plays arbitrarily large files (3 GB, 4 GB, 5 GB, 6 GB, 20 GB+) without
 *      ever loading the whole movie into RAM or hitting the 1.8 GB WASM cap.
 *   2. Exposes real-time multi-language audio track switching across MKV / MP4 /
 *      MOV / WebM containers even in Chrome, Edge, and Firefox.
 */

const MEDIABUNNY_VERSION = '1.66.8';
const MEDIABUNNY_ESM_URL = `https://cdn.jsdelivr.net/npm/mediabunny@${MEDIABUNNY_VERSION}/+esm`;
const MEDIABUNNY_AC3_ESM_URL = `https://cdn.jsdelivr.net/npm/@mediabunny/ac3@${MEDIABUNNY_VERSION}/+esm?deps=mediabunny@${MEDIABUNNY_VERSION}`;

let engineLoadPromise = null;
let loadedMB = null;
let ac3Registered = false;

const LANGUAGE_NAMES = {
  eng: 'English', en: 'English',
  hin: 'Hindi', hi: 'Hindi',
  tam: 'Tamil', ta: 'Tamil',
  tel: 'Telugu', te: 'Telugu',
  mal: 'Malayalam', ml: 'Malayalam',
  kan: 'Kannada', kn: 'Kannada',
  mar: 'Marathi', mr: 'Marathi',
  ben: 'Bengali', bn: 'Bengali',
  pan: 'Punjabi', pa: 'Punjabi',
  guj: 'Gujarati', gu: 'Gujarati',
  urd: 'Urdu', ur: 'Urdu',
  ori: 'Odia', or: 'Odia',
  asm: 'Assamese', as: 'Assamese',
  jpn: 'Japanese', ja: 'Japanese',
  kor: 'Korean', ko: 'Korean',
  zho: 'Chinese', chi: 'Chinese', cmn: 'Mandarin', yue: 'Cantonese', zh: 'Chinese',
  spa: 'Spanish', es: 'Spanish',
  fra: 'French', fre: 'French', fr: 'French',
  deu: 'German', ger: 'German', de: 'German',
  ita: 'Italian', it: 'Italian',
  por: 'Portuguese', pt: 'Portuguese',
  rus: 'Russian', ru: 'Russian',
  ara: 'Arabic', ar: 'Arabic',
  tur: 'Turkish', tr: 'Turkish',
  tha: 'Thai', th: 'Thai',
  ind: 'Indonesian', id: 'Indonesian',
  msa: 'Malay', may: 'Malay', ms: 'Malay',
  vie: 'Vietnamese', vi: 'Vietnamese',
  fil: 'Filipino', tgl: 'Tagalog', tl: 'Tagalog',
  pol: 'Polish', pl: 'Polish',
  nld: 'Dutch', dut: 'Dutch', nl: 'Dutch',
  swe: 'Swedish', sv: 'Swedish',
  nor: 'Norwegian', no: 'Norwegian',
  dan: 'Danish', da: 'Danish',
  fin: 'Finnish', fi: 'Finnish',
  ces: 'Czech', cze: 'Czech', cs: 'Czech',
  hun: 'Hungarian', hu: 'Hungarian',
  ron: 'Romanian', rum: 'Romanian', ro: 'Romanian',
  ell: 'Greek', gre: 'Greek', el: 'Greek',
  heb: 'Hebrew', he: 'Hebrew',
  ukr: 'Ukrainian', uk: 'Ukrainian',
  fas: 'Persian', per: 'Persian', fa: 'Persian',
  und: 'Unknown'
};

const CODEC_LABELS = {
  aac: 'AAC',
  ac3: 'AC-3',
  eac3: 'E-AC-3',
  'ec-3': 'E-AC-3',
  opus: 'Opus',
  vorbis: 'Vorbis',
  flac: 'FLAC',
  mp3: 'MP3',
  dts: 'DTS',
  dca: 'DTS',
  truehd: 'TrueHD',
  mlp: 'MLP',
  'pcm-s16': 'PCM',
  'pcm-s24': 'PCM',
  'pcm-s32': 'PCM',
  'pcm-f32': 'PCM',
  avc: 'H.264',
  hevc: 'HEVC',
  vp9: 'VP9',
  vp8: 'VP8',
  av1: 'AV1'
};

export function languageNameFromCode(code) {
  if (!code) return '';
  const raw = String(code).trim().toLowerCase();
  if (!raw || raw === 'und') return '';
  const primary = raw.split(/[-_]/)[0];
  return LANGUAGE_NAMES[raw] || LANGUAGE_NAMES[primary] || primary.toUpperCase();
}

function formatChannelLabel(channels) {
  const n = Number(channels) || 0;
  if (n === 1) return 'Mono';
  if (n === 2) return 'Stereo';
  if (n === 6) return '5.1';
  if (n === 8) return '7.1';
  return n > 0 ? `${n}ch` : '';
}

function formatCodecLabel(codec, internalCodecId) {
  const key = String(codec || '').toLowerCase();
  if (CODEC_LABELS[key]) return CODEC_LABELS[key];
  const raw = String(internalCodecId || '').toUpperCase();
  if (raw.includes('EAC3') || raw.includes('EC-3')) return 'E-AC-3';
  if (raw.includes('AC3')) return 'AC-3';
  if (raw.includes('DTS')) return 'DTS';
  if (raw.includes('TRUEHD')) return 'TrueHD';
  if (raw.includes('AAC')) return 'AAC';
  if (raw.includes('OPUS')) return 'Opus';
  if (raw.includes('FLAC')) return 'FLAC';
  if (raw.includes('MPEG/L3')) return 'MP3';
  return key ? key.toUpperCase() : '';
}

function buildAudioTrackLabel(trackMeta, index) {
  const parts = [];
  if (trackMeta.name) {
    parts.push(trackMeta.name);
  } else if (trackMeta.langName) {
    parts.push(trackMeta.langName);
  } else {
    parts.push(`Track ${index + 1}`);
  }

  // If the custom name doesn't already mention the language, add it.
  if (
    trackMeta.name &&
    trackMeta.langName &&
    !trackMeta.name.toLowerCase().includes(trackMeta.langName.toLowerCase())
  ) {
    parts.push(`(${trackMeta.langName})`);
  }

  const tech = [trackMeta.codecLabel, trackMeta.channelLabel].filter(Boolean).join(' ');
  return tech ? `${parts.join(' ')} • ${tech}` : parts.join(' ');
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || /abort|cancelled/i.test(String(err.message || ''))));
}

function isAuthError(err) {
  return /\b401\b|unauthor|expired/i.test(String(err?.message || ''));
}

/**
 * Lazily load Mediabunny and register the @mediabunny/ac3 decoder (AC-3 / E-AC-3).
 */
export async function loadStreamingEngine() {
  if (loadedMB) return { MB: loadedMB, ac3Registered };
  if (engineLoadPromise) return engineLoadPromise;

  engineLoadPromise = (async () => {
    const MB = await import(MEDIABUNNY_ESM_URL);
    try {
      const ac3Mod = await import(MEDIABUNNY_AC3_ESM_URL);
      if (typeof ac3Mod?.registerAc3Decoder === 'function') {
        ac3Mod.registerAc3Decoder();
        ac3Registered = true;
      }
    } catch (err) {
      // AC-3/E-AC-3 addon is optional; AAC/Opus/MP3/FLAC still work natively.
      console.warn('CloudPlayer: @mediabunny/ac3 failed to load; AC-3/E-AC-3 may require native browser support.', err);
      ac3Registered = false;
    }
    loadedMB = MB;
    return { MB, ac3Registered };
  })().catch(err => {
    engineLoadPromise = null;
    throw new Error(`Could not load streaming engine: ${err?.message || err}`);
  });

  return engineLoadPromise;
}

/**
 * Create a fresh Mediabunny Input pointing at the Service Worker Range stream.
 * Reads only tiny byte ranges (header / Cues / active Cluster) regardless of file size.
 */
function openUrlInput(MB, url) {
  const source = new MB.UrlSource(url, {
    getRetryDelay: attempt => (attempt >= 3 ? null : Math.min(1000 * 2 ** attempt, 4000))
  });
  return new MB.Input({
    source,
    formats: MB.ALL_FORMATS
  });
}

async function readTrackMetadataList(audioTracks) {
  const results = [];
  for (let i = 0; i < audioTracks.length; i++) {
    const track = audioTracks[i];
    const [langCodeRaw, nameRaw, codecRaw, channelsRaw, sampleRateRaw, canDecode] = await Promise.all([
      track.getLanguageCode?.().catch(() => 'und'),
      track.getName?.().catch(() => null),
      track.getCodec?.().catch(() => null),
      track.getNumberOfChannels?.().catch(() => track.numberOfChannels || track.channels || 0),
      track.getSampleRate?.().catch(() => track.sampleRate || 0),
      track.canDecode?.().catch(() => false)
    ]);

    const langCode = String(langCodeRaw || 'und').trim().toLowerCase();
    const langName = languageNameFromCode(langCode);
    const name = nameRaw ? String(nameRaw).trim() : '';
    const codec = codecRaw ? String(codecRaw) : '';
    const internalCodecId = track.internalCodecId || '';
    const channels = Number(channelsRaw || track.numberOfChannels || track.channels || 0);
    const sampleRate = Number(sampleRateRaw || track.sampleRate || 0);
    const codecLabel = formatCodecLabel(codec, internalCodecId);
    const channelLabel = formatChannelLabel(channels);

    const meta = {
      index: i,
      id: track.id ?? i,
      langCode,
      langName,
      name,
      codec,
      internalCodecId,
      codecLabel,
      channels,
      channelLabel,
      sampleRate,
      canDecode: Boolean(canDecode),
      isDefault: Boolean(track.disposition?.default ?? i === 0),
      rawTrack: track
    };
    meta.label = buildAudioTrackLabel(meta, i);
    results.push(meta);
  }
  return results;
}

/* ==========================================================================
   Fast Pure-JS EBML / Matroska (MKV) Header Track Scanner (256 KB Range read)
   Works instantaneously even on 4–20 GB MKVs with zero CDN dependency.
   ========================================================================== */
function readEbmlVint(bytes, pos, maskMarker = true) {
  if (pos >= bytes.length) return null;
  const first = bytes[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    len++;
    mask >>= 1;
  }
  if (len > 8 || pos + len > bytes.length) return null;
  let value = maskMarker ? first & (mask - 1) : first;
  let unknown = maskMarker && value === mask - 1;
  for (let i = 1; i < len; i++) {
    const b = bytes[pos + i];
    value = value * 256 + b;
    if (b !== 0xff) unknown = false;
  }
  return { value, length: len, unknown };
}

function readEbmlUint(bytes, start, size) {
  let v = 0;
  for (let i = 0; i < size && start + i < bytes.length; i++) {
    v = v * 256 + bytes[start + i];
  }
  return v;
}

function readEbmlText(bytes, start, size) {
  const slice = bytes.subarray(start, Math.min(bytes.length, start + size));
  return new TextDecoder('utf-8', { fatal: false }).decode(slice).replace(/\0+$/, '').trim();
}

function parseMkvAudioTracksFromHeader(bytes) {
  // Verify EBML magic bytes: 0x1A 0x45 0xDF 0xA3
  if (bytes.length < 16 || bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
    return null;
  }

  // Locate Segment (0x18538067) -> Tracks (0x1654AE6B)
  const findChild = (start, end, targetId) => {
    let p = start;
    while (p < end) {
      const id = readEbmlVint(bytes, p, false);
      if (!id) return null;
      const sz = readEbmlVint(bytes, p + id.length, true);
      if (!sz) return null;
      const dataStart = p + id.length + sz.length;
      const dataEnd = sz.unknown ? end : Math.min(end, dataStart + sz.value);
      if (id.value === targetId) return { dataStart, dataEnd };
      if (sz.unknown) return null;
      p = dataEnd;
    }
    return null;
  };

  const segment = findChild(0, bytes.length, 0x18538067);
  if (!segment) return null;
  const tracksEl = findChild(segment.dataStart, segment.dataEnd, 0x1654ae6b);
  if (!tracksEl) return null;

  const audioTracks = [];
  let p = tracksEl.dataStart;
  while (p < tracksEl.dataEnd) {
    const id = readEbmlVint(bytes, p, false);
    if (!id) break;
    const sz = readEbmlVint(bytes, p + id.length, true);
    if (!sz) break;
    const entryStart = p + id.length + sz.length;
    const entryEnd = sz.unknown ? tracksEl.dataEnd : Math.min(tracksEl.dataEnd, entryStart + sz.value);
    p = entryEnd;

    if (id.value !== 0xae) continue; // TrackEntry

    let trackNumber = audioTracks.length + 1;
    let trackType = 0;
    let langCode = 'und';
    let langIetf = '';
    let name = '';
    let codecId = '';
    let channels = 0;
    let isDefault = true;

    let ep = entryStart;
    while (ep < entryEnd) {
      const cid = readEbmlVint(bytes, ep, false);
      if (!cid) break;
      const csz = readEbmlVint(bytes, ep + cid.length, true);
      if (!csz) break;
      const ds = ep + cid.length + csz.length;
      const de = csz.unknown ? entryEnd : Math.min(entryEnd, ds + csz.value);
      ep = de;

      if (cid.value === 0xd7) trackNumber = readEbmlUint(bytes, ds, de - ds);
      else if (cid.value === 0x83) trackType = readEbmlUint(bytes, ds, de - ds);
      else if (cid.value === 0x88) isDefault = readEbmlUint(bytes, ds, de - ds) !== 0;
      else if (cid.value === 0x22b59c) langCode = readEbmlText(bytes, ds, de - ds).toLowerCase() || 'und';
      else if (cid.value === 0x22b59d) langIetf = readEbmlText(bytes, ds, de - ds).toLowerCase();
      else if (cid.value === 0x536e) name = readEbmlText(bytes, ds, de - ds);
      else if (cid.value === 0x86) codecId = readEbmlText(bytes, ds, de - ds);
      else if (cid.value === 0xe1) {
        // Audio element -> Channels (0x9F)
        let ap = ds;
        while (ap < de) {
          const aid = readEbmlVint(bytes, ap, false);
          if (!aid) break;
          const asz = readEbmlVint(bytes, ap + aid.length, true);
          if (!asz) break;
          const ads = ap + aid.length + asz.length;
          const ade = asz.unknown ? de : Math.min(de, ads + asz.value);
          ap = ade;
          if (aid.value === 0x9f) channels = readEbmlUint(bytes, ads, ade - ads);
        }
      }
    }

    if (trackType !== 2) continue; // 2 = Audio

    const effectiveLang = langIetf || langCode || 'und';
    const langName = languageNameFromCode(effectiveLang);
    const codecLabel = formatCodecLabel('', codecId);
    const channelLabel = formatChannelLabel(channels);
    const meta = {
      index: audioTracks.length,
      id: trackNumber,
      langCode: effectiveLang,
      langName,
      name,
      codec: codecLabel.toLowerCase(),
      internalCodecId: codecId,
      codecLabel,
      channels,
      channelLabel,
      sampleRate: 0,
      canDecode: true,
      isDefault
    };
    meta.label = buildAudioTrackLabel(meta, meta.index);
    audioTracks.push(meta);
  }

  return audioTracks;
}

async function inspectMkvTracksFast(url) {
  const res = await fetch(url, {
    method: 'GET',
    headers: { Range: 'bytes=0-262143' },
    cache: 'no-store'
  });
  if (!res.ok && res.status !== 206) return null;
  const buf = new Uint8Array(await res.arrayBuffer());
  return parseMkvAudioTracksFromHeader(buf);
}

/**
 * Lightweight metadata-only Range probe to discover all audio language tracks
 * even for 4–20 GB movies (downloads only container headers).
 */
export async function inspectMediaTracks(url) {
  // Fast path: parse MKV/WebM EBML Tracks header directly in <100ms
  let fastMkvTracks = null;
  try {
    fastMkvTracks = await inspectMkvTracksFast(url);
  } catch (_) { /* fall through to Mediabunny */ }

  try {
    const { MB, ac3Registered: hasAc3 } = await loadStreamingEngine();
    const input = openUrlInput(MB, url);
    try {
      const [audioTracks, videoTrack] = await Promise.all([
        input.getAudioTracks().catch(() => []),
        input.getPrimaryVideoTrack().catch(() => null)
      ]);

      const audio = await readTrackMetadataList(audioTracks || []);
      const videoInfo = videoTrack
        ? {
            codec: await videoTrack.getCodec?.().catch(() => null),
            width: Number(videoTrack.displayWidth || videoTrack.codedWidth || 0),
            height: Number(videoTrack.displayHeight || videoTrack.codedHeight || 0),
            canDecode: Boolean(await videoTrack.canDecode?.().catch(() => false))
          }
        : null;

      if (audio.length > 0) {
        return {
          duration: 0,
          video: videoInfo,
          audioTracks: audio.map(({ rawTrack, ...pub }) => pub),
          ac3Available: hasAc3
        };
      }
    } finally {
      try { input.dispose?.(); } catch (_) { /* ignore */ }
    }
  } catch (err) {
    if (fastMkvTracks && fastMkvTracks.length > 0) {
      console.warn('CloudPlayer: using fast MKV header track list:', err?.message || err);
      return { duration: 0, video: null, audioTracks: fastMkvTracks, ac3Available: ac3Registered };
    }
    throw err;
  }

  return {
    duration: 0,
    video: null,
    audioTracks: fastMkvTracks || [],
    ac3Available: ac3Registered
  };
}

/**
 * Real-time streaming media player using Mediabunny CanvasSink + AudioBufferSink.
 * Renders directly onto a <canvas> and Web Audio API with zero full-file downloads.
 */
export class StreamPlayer {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.cb = callbacks;

    this.MB = null;
    this.input = null;
    this.videoTrack = null;
    this.audioTracks = [];
    this.audioMeta = [];
    this.activeAudioIndex = 0;

    this.canvasSink = null;
    this.audioSink = null;
    this.videoIter = null;
    this.audioIter = null;

    this.audioCtx = null;
    this.gainNode = null;
    this.scheduledSources = new Set();

    // Playback state & A/V clock
    this.duration = 0;
    this.width = 0;
    this.height = 0;
    this.playbackRate = 1;
    this.volume = 1;
    this.muted = false;
    this.paused = true;
    this.buffering = false;
    this.ended = false;
    this.destroyed = false;

    // Master media time anchor:
    // mediaTime = anchorMediaTime + (audioCtx.currentTime - anchorAudioTime) * playbackRate
    this.anchorMediaTime = 0;
    this.anchorAudioTime = 0;
    this.lastRenderedMediaTime = 0;
    this.lastTimeUpdateSent = 0;
    this.audioNextEndTime = 0;
    this.audioEof = false;
    this.videoEof = false;
    this.pendingVideoFrame = null;
    this.nextFramePromise = null;
    this.rafId = 0;
    this.runToken = 0;
    this.audioToken = 0;
  }

  ensureAudioContext() {
    if (!this.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AC();
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
      this.gainNode.connect(this.audioCtx.destination);
    }
    return this.audioCtx;
  }

  getCurrentTime() {
    if (this.paused || this.buffering || !this.audioCtx) {
      return Math.max(0, Math.min(this.duration || Infinity, this.anchorMediaTime));
    }
    const elapsed = Math.max(0, this.audioCtx.currentTime - this.anchorAudioTime);
    const t = this.anchorMediaTime + elapsed * this.playbackRate;
    return this.duration > 0 ? Math.min(this.duration, t) : Math.max(0, t);
  }

  setClock(mediaTime) {
    this.anchorMediaTime = Math.max(0, mediaTime);
    if (this.audioCtx) {
      this.anchorAudioTime = this.audioCtx.currentTime;
    }
  }

  isPaused() {
    return this.paused;
  }

  getDuration() {
    return this.duration;
  }

  getAudioTracks() {
    return this.audioMeta.map(({ rawTrack, ...pub }) => pub);
  }

  getActiveAudioIndex() {
    return this.activeAudioIndex;
  }

  async start(url, options = {}) {
    if (this.destroyed) return null;

    this.playbackRate = Number(options.playbackRate) || 1;
    this.volume = options.volume != null ? Number(options.volume) : 1;
    this.muted = Boolean(options.muted);
    const startTime = Math.max(0, Number(options.startTime) || 0);

    this.cb.onBuffering?.(true, 'Connecting streaming engine…');

    const { MB, ac3Registered: hasAc3 } = await loadStreamingEngine();
    if (this.destroyed) return null;
    this.MB = MB;

    this.input = openUrlInput(MB, url);

    const [videoTrack, audioTracks, duration] = await Promise.all([
      this.input.getPrimaryVideoTrack(),
      this.input.getAudioTracks(),
      this.input.computeDuration().catch(() => 0)
    ]);

    if (this.destroyed) return null;

    if (!videoTrack) {
      throw Object.assign(new Error('No video track was found in this file.'), {
        kind: 'unsupported-video'
      });
    }

    const canDecodeVideo = await videoTrack.canDecode?.().catch(() => false);
    if (!canDecodeVideo) {
      const vCodec = formatCodecLabel(await videoTrack.getCodec?.().catch(() => ''), videoTrack.internalCodecId);
      throw Object.assign(
        new Error(
          `Your browser cannot hardware-decode this video codec (${vCodec || 'unknown'}). Try opening in Chrome/Edge or Google Drive.`
        ),
        { kind: 'unsupported-video' }
      );
    }

    this.videoTrack = videoTrack;
    this.audioTracks = audioTracks || [];
    this.audioMeta = await readTrackMetadataList(this.audioTracks);
    this.duration = Number.isFinite(duration) ? duration : 0;
    this.width = Number(videoTrack.displayWidth || videoTrack.codedWidth || 1280);
    this.height = Number(videoTrack.displayHeight || videoTrack.codedHeight || 720);

    this.canvas.width = this.width;
    this.canvas.height = this.height;

    // Choose requested audio track if valid, else first decodable track
    let chosenIdx = Number.isInteger(options.audioTrackIndex) ? options.audioTrackIndex : -1;
    if (chosenIdx < 0 || chosenIdx >= this.audioMeta.length) {
      const preferredDecodable = this.audioMeta.find(t => t.isDefault && t.canDecode);
      const anyDecodable = this.audioMeta.find(t => t.canDecode);
      chosenIdx = preferredDecodable ? preferredDecodable.index : anyDecodable ? anyDecodable.index : 0;
    }

    if (this.audioMeta.length > 0 && !this.audioMeta[chosenIdx].canDecode) {
      const alt = this.audioMeta.find(t => t.canDecode);
      if (alt) {
        chosenIdx = alt.index;
      } else {
        const aCodec = this.audioMeta[chosenIdx].codecLabel || 'unknown';
        const hint = !hasAc3 && (aCodec === 'AC-3' || aCodec === 'E-AC-3')
          ? ' The AC-3/E-AC-3 decoder module could not load from CDN.'
          : '';
        throw Object.assign(
          new Error(
            `This audio codec (${aCodec}) is not supported for direct streaming in this browser.${hint}`
          ),
          { kind: 'unsupported-audio', audioTracks: this.getAudioTracks() }
        );
      }
    }

    this.activeAudioIndex = chosenIdx;
    this.canvasSink = new MB.CanvasSink(videoTrack, {
      poolSize: 3
    });

    this.setClock(startTime);
    this.cb.onReady?.({
      duration: this.duration,
      width: this.width,
      height: this.height,
      audioTracks: this.getAudioTracks(),
      activeAudioIndex: this.activeAudioIndex
    });

    await this.restartFrom(startTime, { autoPlay: options.autoPlay !== false });
    return {
      duration: this.duration,
      width: this.width,
      height: this.height,
      audioTracks: this.getAudioTracks(),
      activeAudioIndex: this.activeAudioIndex
    };
  }

  stopScheduledAudio() {
    for (const node of this.scheduledSources) {
      try {
        node.onended = null;
        node.stop();
        node.disconnect();
      } catch (_) { /* already stopped */ }
    }
    this.scheduledSources.clear();
  }

  async cancelVideoIterator() {
    if (this.videoIter) {
      const it = this.videoIter;
      this.videoIter = null;
      try { await it.return?.(); } catch (_) { /* ignore */ }
    }
    this.pendingVideoFrame = null;
    this.nextFramePromise = null;
  }

  async cancelAudioIterator() {
    this.audioToken += 1;
    if (this.audioIter) {
      const it = this.audioIter;
      this.audioIter = null;
      try { await it.return?.(); } catch (_) { /* ignore */ }
    }
    this.stopScheduledAudio();
  }

  drawFrame(wrapped) {
    if (!wrapped?.canvas || !this.ctx) return;
    if (
      wrapped.canvas.width &&
      wrapped.canvas.height &&
      (this.canvas.width !== wrapped.canvas.width || this.canvas.height !== wrapped.canvas.height)
    ) {
      this.canvas.width = wrapped.canvas.width;
      this.canvas.height = wrapped.canvas.height;
      this.width = wrapped.canvas.width;
      this.height = wrapped.canvas.height;
    }
    this.ctx.drawImage(wrapped.canvas, 0, 0, this.canvas.width, this.canvas.height);
    this.lastRenderedMediaTime = wrapped.timestamp;
  }

  async restartFrom(targetTime, { autoPlay = true } = {}) {
    if (this.destroyed) return;
    const myRun = ++this.runToken;
    const clamped = this.duration > 0 ? Math.max(0, Math.min(this.duration - 0.1, targetTime)) : Math.max(0, targetTime);

    this.ended = false;
    this.videoEof = false;
    this.audioEof = this.audioMeta.length === 0;
    this.buffering = true;
    this.cb.onBuffering?.(true, clamped > 0 ? 'Seeking…' : 'Buffering…');

    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }

    await Promise.all([this.cancelVideoIterator(), this.cancelAudioIterator()]);
    if (this.destroyed || myRun !== this.runToken) return;

    this.setClock(clamped);
    this.cb.onTimeUpdate?.(clamped);

    try {
      // Grab the initial video frame right away so seeking feels instant.
      const iter = this.canvasSink.canvases(clamped);
      this.videoIter = iter;
      const first = await iter.next();
      if (this.destroyed || myRun !== this.runToken) {
        try { await iter.return?.(); } catch (_) { /* ignore */ }
        return;
      }

      if (first.done) {
        this.videoEof = true;
      } else {
        this.drawFrame(first.value);
        this.pendingVideoFrame = null;
        this.pumpNextVideoFrame(myRun);
      }
    } catch (err) {
      if (this.destroyed || myRun !== this.runToken || isAbortError(err)) return;
      this.handleFatalError(err);
      return;
    }

    this.buffering = false;
    this.cb.onBuffering?.(false);

    if (autoPlay) {
      await this.play();
    } else {
      this.paused = true;
      this.cb.onPause?.();
    }
  }

  pumpNextVideoFrame(myRun) {
    if (this.destroyed || myRun !== this.runToken || !this.videoIter || this.nextFramePromise) return;
    const iter = this.videoIter;
    this.nextFramePromise = iter
      .next()
      .then(result => {
        if (this.destroyed || myRun !== this.runToken || this.videoIter !== iter) return;
        this.nextFramePromise = null;
        if (result.done) {
          this.videoEof = true;
          return;
        }
        this.pendingVideoFrame = result.value;
      })
      .catch(err => {
        this.nextFramePromise = null;
        if (this.destroyed || myRun !== this.runToken || isAbortError(err)) return;
        this.handleFatalError(err);
      });
  }

  startAudioPump(startMediaTime) {
    if (this.destroyed || !this.audioMeta.length) return;
    const meta = this.audioMeta[this.activeAudioIndex];
    if (!meta || !meta.canDecode || !meta.rawTrack) return;

    const audioCtx = this.ensureAudioContext();
    const myAudio = ++this.audioToken;
    const myRun = this.runToken;

    this.audioEof = false;
    this.audioNextEndTime = audioCtx.currentTime + 0.06;

    const sink = new this.MB.AudioBufferSink(meta.rawTrack);
    this.audioSink = sink;
    const iter = sink.buffers(Math.max(0, startMediaTime));
    this.audioIter = iter;

    (async () => {
      try {
        while (!this.destroyed && myAudio === this.audioToken && myRun === this.runToken && !this.paused) {
          // Keep ~1.6 seconds of audio scheduled ahead in Web Audio.
          const aheadSec = this.audioNextEndTime - audioCtx.currentTime;
          if (aheadSec > 1.6) {
            await new Promise(r => setTimeout(r, 80));
            continue;
          }

          const { value, done } = await iter.next();
          if (this.destroyed || myAudio !== this.audioToken || myRun !== this.runToken || this.paused) break;

          if (done) {
            this.audioEof = true;
            break;
          }

          const buf = value?.buffer;
          if (!buf) continue;

          // If the decoded buffer starts before our seek target, trim the front cleanly.
          const bufStart = Number(value.timestamp) || 0;
          const bufEnd = bufStart + buf.duration;
          const nowMedia = this.getCurrentTime();
          if (bufEnd <= nowMedia - 0.05) continue;

          let offsetInBuf = 0;
          let playAtAudioTime = audioCtx.currentTime + Math.max(0, (bufStart - nowMedia) / this.playbackRate);

          if (bufStart < nowMedia) {
            offsetInBuf = Math.max(0, nowMedia - bufStart);
            playAtAudioTime = Math.max(audioCtx.currentTime + 0.01, this.audioNextEndTime);
          } else {
            playAtAudioTime = Math.max(playAtAudioTime, this.audioNextEndTime, audioCtx.currentTime + 0.01);
          }

          const src = audioCtx.createBufferSource();
          src.buffer = buf;
          src.playbackRate.value = this.playbackRate;
          src.connect(this.gainNode);

          const remainingDur = Math.max(0, buf.duration - offsetInBuf);
          const scheduledDuration = remainingDur / this.playbackRate;
          src.start(playAtAudioTime, offsetInBuf);
          this.scheduledSources.add(src);
          src.onended = () => {
            this.scheduledSources.delete(src);
            try { src.disconnect(); } catch (_) { /* ignore */ }
          };

          this.audioNextEndTime = playAtAudioTime + scheduledDuration;
        }
      } catch (err) {
        if (this.destroyed || myAudio !== this.audioToken || myRun !== this.runToken || isAbortError(err)) return;
        this.handleFatalError(err);
      }
    })();
  }

  startRenderLoop() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    const myRun = this.runToken;

    const tick = () => {
      if (this.destroyed || this.paused || myRun !== this.runToken) {
        this.rafId = 0;
        return;
      }

      const nowMedia = this.getCurrentTime();

      // Advance video frames synced to the audio master clock.
      if (this.pendingVideoFrame) {
        const delta = this.pendingVideoFrame.timestamp - nowMedia;
        if (delta <= 0.018) {
          this.drawFrame(this.pendingVideoFrame);
          this.pendingVideoFrame = null;
          this.pumpNextVideoFrame(myRun);
        }
      } else if (!this.videoEof) {
        this.pumpNextVideoFrame(myRun);
      }

      // Emit throttled timeupdate events for seekbar, captions & Continue Watching.
      const perfNow = performance.now();
      if (perfNow - this.lastTimeUpdateSent >= 120) {
        this.lastTimeUpdateSent = perfNow;
        this.cb.onTimeUpdate?.(nowMedia);
      }

      if (this.videoEof && (this.audioEof || !this.audioMeta.length) && this.scheduledSources.size === 0) {
        this.paused = true;
        this.ended = true;
        this.cb.onTimeUpdate?.(this.duration || nowMedia);
        this.cb.onPause?.();
        this.cb.onEnded?.();
        this.rafId = 0;
        return;
      }

      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  async play() {
    if (this.destroyed) return;
    if (this.ended) {
      await this.restartFrom(0, { autoPlay: true });
      return;
    }

    const audioCtx = this.ensureAudioContext();
    if (audioCtx.state === 'suspended') {
      await Promise.race([
        audioCtx.resume().catch(() => {}),
        new Promise(r => setTimeout(r, 350))
      ]);
    }
    if (audioCtx.state === 'suspended' && this.audioMeta.length > 0) {
      this.paused = true;
      this.cb.onPause?.();
      this.cb.onAutoplayBlocked?.();
      return;
    }

    if (!this.paused) return;
    const resumeAt = this.anchorMediaTime;
    this.paused = false;
    this.setClock(resumeAt);

    await this.cancelAudioIterator();
    if (this.audioMeta.length > 0) {
      this.startAudioPump(resumeAt);
    }

    this.cb.onPlay?.();
    this.startRenderLoop();
  }

  async pause() {
    if (this.paused) return;
    const current = this.getCurrentTime();
    this.paused = true;
    this.setClock(current);

    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    await this.cancelAudioIterator();
    this.cb.onTimeUpdate?.(current);
    this.cb.onPause?.();
  }

  async seek(targetTime) {
    if (this.destroyed) return;
    const wasPlaying = !this.paused;
    await this.restartFrom(targetTime, { autoPlay: wasPlaying });
  }

  async switchAudioTrack(index) {
    if (this.destroyed) return false;
    const target = this.audioMeta[index];
    if (!target) return false;

    if (!target.canDecode) {
      throw Object.assign(
        new Error(`Audio track "${target.label}" (${target.codecLabel || 'unknown'}) cannot be decoded in this browser.`),
        { kind: 'unsupported-audio' }
      );
    }

    const nowMedia = this.getCurrentTime();
    const wasPlaying = !this.paused;
    this.activeAudioIndex = index;
    this.setClock(nowMedia);

    await this.cancelAudioIterator();
    if (wasPlaying) {
      this.startAudioPump(nowMedia);
    }
    return true;
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, Number(vol) || 0));
    if (this.gainNode) {
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
    }
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (this.gainNode) {
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
    }
  }

  async setPlaybackRate(rate) {
    const clamped = Math.max(0.5, Math.min(2, Number(rate) || 1));
    if (Math.abs(clamped - this.playbackRate) < 0.001) return;
    const nowMedia = this.getCurrentTime();
    const wasPlaying = !this.paused;
    this.playbackRate = clamped;
    this.setClock(nowMedia);

    if (wasPlaying && this.audioMeta.length > 0) {
      await this.cancelAudioIterator();
      this.startAudioPump(nowMedia);
    }
  }

  handleFatalError(err) {
    this.paused = true;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.stopScheduledAudio();
    this.cb.onBuffering?.(false);
    this.cb.onError?.(
      Object.assign(err instanceof Error ? err : new Error(String(err)), {
        kind: isAuthError(err) ? 'auth' : 'stream'
      })
    );
  }

  async destroy() {
    this.destroyed = true;
    this.paused = true;
    this.runToken += 1;

    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }

    await Promise.all([this.cancelVideoIterator(), this.cancelAudioIterator()]);

    try { this.input?.dispose?.(); } catch (_) { /* ignore */ }
    this.input = null;
    this.canvasSink = null;
    this.audioSink = null;

    if (this.audioCtx) {
      try { await this.audioCtx.close(); } catch (_) { /* ignore */ }
      this.audioCtx = null;
      this.gainNode = null;
    }
  }
}
