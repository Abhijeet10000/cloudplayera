/* CloudPlayer — GitHub Pages static edition. No backend functions, no server proxy.
 * Fast-playback edition (v2.0):
 *  - Direct native HTML5 Range streaming first (with MIME hints & SW ack).
 *  - Never triggers FFmpeg for 401/403/404/429/5xx, network errors, or missing SW.
 *  - Multi-tier FFmpeg.wasm 0.12.10 pipeline: inspect -> remux (-c copy) ->
 *    audio-only encode -> video-only encode -> full H.264/AAC encode.
 *  - Single download reused across tiers, with live byte progress & AbortController.
 *  - Browser-cached immutable FFmpeg CDN assets (cache: 'force-cache').
 *  - Verified IndexedDB caching (writes only after playback metadata loads) with
 *    LRU eviction, quota safety, fast metadata-only miss checks, and UI controls.
 */

(() => {
  'use strict';

  const CONFIG = window.CONFIG || {};
  const $ = id => document.getElementById(id);
  const VIDEO_EXTENSIONS = new Set(['mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v']);
  const SUBTITLE_EXTENSIONS = new Set(['vtt']);
  const DRIVE_SCOPE = [
    'openid',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/drive.readonly'
  ].join(' ');
  const video = $('video');

  // FFmpeg.wasm is loaded only when native playback genuinely fails due to a
  // codec/container issue (never for auth, network, or HTTP errors).
  // GitHub Pages cannot set COOP/COEP headers required for SharedArrayBuffer,
  // so we intentionally stay on the single-threaded ESM core build.
  const FFMPEG_VERSION = '0.12.10';
  const FFMPEG_PACKAGE_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/umd`;
  const FFMPEG_CORE_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${FFMPEG_VERSION}/dist/esm`;

  const MIME_BY_EXT = {
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mkv: 'video/x-matroska',
    webm: 'video/webm',
    mov: 'video/quicktime',
    avi: 'video/x-msvideo',
    vtt: 'text/vtt'
  };

  let ffmpegInstance = null;
  let ffmpegLoadPromise = null;
  let ffmpegResourceUrls = [];
  let ffmpegLogTail = [];
  let ffmpegExecLog = [];
  let ffmpegCurrentStage = '';
  let ffmpegDurationHint = 0;
  let swSupportsAck = null;

  let activeConversion = null; // { key, version, abortController, promise, engineRunning }
  let activeLoadedMetaHandler = null;
  let activeProbeController = null;
  let currentFallbackAttempted = false;
  let usingConvertedPlayback = false;
  let activeConvertedUrl = '';
  let activePlaybackSource = 'native'; // 'native' | 'cache' | 'converted' | 'stream'
  let playbackVersion = 0;
  let lastStreamEvents = new Map(); // fileId -> { type, status, reason, message, at }

  // Streaming large-file / multi-language engine (no 1.8 GB cap)
  let streamModulePromise = null;
  let activeStreamPlayer = null;
  let usingStreamPlayer = false;
  let detectedAudioTracks = [];
  let selectedAudioTrackIndex = 0;
  let streamSubtitleCues = [];
  let streamSubtitlesEnabled = false;
  let streamInspectVersion = 0;
  let lastSavedStreamAt = 0;
  const streamCanvas = $('streamCanvas');
  const streamSubEl = $('streamSubtitleOverlay');

  // Converted/remuxed copies are cached locally in IndexedDB.
  const CONVERTED_CACHE_DB = 'cloudplayer-converted-cache-v1';
  const CONVERTED_CACHE_VIDEO_STORE = 'videos';
  const CONVERTED_CACHE_META_STORE = 'metadata';
  const MAX_CACHED_VIDEO_BYTES = 750 * 1024 * 1024;
  const MAX_CONVERTED_CACHE_BYTES = 1536 * 1024 * 1024;
  const MAX_CONVERSION_BYTES = 1800 * 1024 * 1024;
  const CONFIRM_CONVERSION_MB = 700;
  let convertedCacheDbPromise = null;

  let movies = [];
  let currentMovie = null;
  let manualMovies = readJSON('cp_manual', []);
  let favourites = readJSON('cp_favourites', []);
  let token = '';
  let tokenExpiry = 0;
  let accountEmail = '';
  let driveConnected = false;
  let tokenClient = null;
  let serviceWorkerRegistration = null;
  let toastTimer = null;
  let pendingResumeOnReconnect = false;
  let folderStack = readJSON('cp_folder_stack', []);
  let folderId = localStorage.getItem('cp_folder_id') || CONFIG.MOVIES_FOLDER_ID || '';
  let folderFiles = [];
  let childFolders = [];

  if (!Array.isArray(manualMovies)) manualMovies = [];
  if (!Array.isArray(favourites)) favourites = [];
  if (!Array.isArray(folderStack)) folderStack = [];
  if (folderId && !folderStack.length) {
    folderStack = [{ id: folderId, name: folderId === 'root' ? 'My Drive' : 'Movies' }];
  }

  function readJSON(key, fallback) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || 'null');
      return value == null ? fallback : value;
    } catch (_) {
      return fallback;
    }
  }

  function writeJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {
      toast('Browser storage is full. Some settings could not be saved.');
    }
  }

  function toast(message) {
    const node = $('toast');
    if (!node) return;
    node.textContent = message;
    node.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('show'), 3600);
  }

  function fmt(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    seconds = Math.floor(seconds);
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    return h
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
  }

  function describeError(error) {
    if (!error) return 'Unknown error';
    if (error instanceof Error) return error.message || error.name || 'Error';
    if (typeof error === 'string') return error;
    try {
      const json = JSON.stringify(error);
      if (json && json !== '{}') return json;
    } catch (_) { /* ignore */ }
    return String(error);
  }

  function isAbortError(error) {
    return Boolean(error && (error.name === 'AbortError' || /aborted|cancelled by user/i.test(describeError(error))));
  }

  function fileExtension(name) {
    const str = String(name || '');
    const dot = str.lastIndexOf('.');
    if (dot <= 0 || dot === str.length - 1) return '';
    return str.slice(dot + 1).toLowerCase();
  }

  function baseName(name) {
    return String(name || '').replace(/\.[^.]+$/, '').trim().toLowerCase();
  }

  function formatBytes(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let size = num;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
      size /= 1024;
      index++;
    }
    return `${size.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
  }

  function buildStreamUrl(fileId, fileName, driveMime, isSubtitle = false) {
    const url = new URL(`./stream/${encodeURIComponent(fileId)}`, document.baseURI);
    const ext = isSubtitle ? 'vtt' : fileExtension(fileName);
    const rawMime = String(driveMime || '').trim().toLowerCase();
    const hintMime = isSubtitle
      ? 'text/vtt'
      : (/^(video|audio)\//.test(rawMime) ? rawMime : (MIME_BY_EXT[ext] || ''));
    if (hintMime) url.searchParams.set('mime', hintMime);
    if (ext) url.searchParams.set('ext', ext);
    return url.href;
  }

  function buildProbeUrl(rawUrl) {
    try {
      const url = new URL(rawUrl, document.baseURI);
      if (url.origin === location.origin && url.pathname.includes('/stream/')) {
        url.searchParams.set('probe', '1');
      }
      return url.href;
    } catch (_) {
      return rawUrl;
    }
  }

  /* ========================================================================
     Loading / Progress / Recovery Overlay
     ======================================================================== */
  function showLoading(show, message = 'Loading video…', options = {}) {
    const overlay = $('videoLoading');
    const spinner = $('loadingSpinner');
    const stageEl = $('loadingStage');
    const textEl = $('loadingText');
    const progressWrap = $('loadingProgressWrap');
    const progressBar = progressWrap ? progressWrap.querySelector('.loading-progress-bar') : null;
    const progressFill = $('loadingProgressFill');
    const progressMeta = $('loadingProgressMeta');
    const actionsEl = $('loadingActions');

    if (!overlay) return;
    if (!show) {
      overlay.style.display = 'none';
      if (stageEl) stageEl.hidden = true;
      if (progressWrap) progressWrap.hidden = true;
      if (actionsEl) {
        actionsEl.hidden = true;
        actionsEl.replaceChildren();
      }
      return;
    }

    const {
      stage = '',
      percent = null,
      indeterminate = false,
      meta = '',
      showSpinner = true,
      actions = []
    } = options;

    if (spinner) spinner.style.display = showSpinner ? 'block' : 'none';

    if (stageEl) {
      stageEl.textContent = stage;
      stageEl.hidden = !stage;
    }

    if (textEl) {
      const stagePrefix = (!stageEl && stage) ? `[${stage}] ` : '';
      const percentSuffix = (!progressWrap && Number.isFinite(percent)) ? ` (${Math.round(percent)}%)` : '';
      textEl.textContent = `${stagePrefix}${message}${percentSuffix}`;
    }

    if (progressWrap && progressBar && progressFill && progressMeta) {
      const showBar = indeterminate || (Number.isFinite(percent) && percent >= 0);
      progressWrap.hidden = !showBar;
      if (showBar) {
        if (indeterminate) {
          progressBar.classList.add('indeterminate');
          progressFill.style.width = '38%';
        } else {
          progressBar.classList.remove('indeterminate');
          const clamped = Math.max(0, Math.min(100, Math.round(percent)));
          progressFill.style.width = `${clamped}%`;
        }
        progressMeta.textContent = meta || (Number.isFinite(percent) ? `${Math.round(percent)}%` : '');
        progressMeta.hidden = !progressMeta.textContent;
      }
    }

    if (actionsEl) {
      actionsEl.replaceChildren();
      if (Array.isArray(actions) && actions.length) {
        actions.forEach(action => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = action.primary ? 'primary' : 'cbtn';
          btn.textContent = action.label;
          btn.addEventListener('click', action.onClick);
          actionsEl.appendChild(btn);
        });
        actionsEl.hidden = false;
      } else {
        actionsEl.hidden = true;
      }
    }

    overlay.style.display = 'grid';
  }

  /* ========================================================================
     IndexedDB Converted/Remuxed Video Cache
     ======================================================================== */
  function convertedCacheKey(movie) {
    const identity = movie.driveId
      ? `drive:${movie.driveId}:${movie.modifiedTime || movie.created || ''}:${movie.size || ''}`
      : `url:${movie.url || ''}`;
    return `cloudplayer-v1:${identity}`;
  }

  function openConvertedCache() {
    if (!('indexedDB' in window)) {
      return Promise.reject(new Error('IndexedDB is not available in this browser.'));
    }
    if (!convertedCacheDbPromise) {
      convertedCacheDbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(CONVERTED_CACHE_DB, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(CONVERTED_CACHE_VIDEO_STORE)) {
            db.createObjectStore(CONVERTED_CACHE_VIDEO_STORE, { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains(CONVERTED_CACHE_META_STORE)) {
            const metadata = db.createObjectStore(CONVERTED_CACHE_META_STORE, { keyPath: 'key' });
            metadata.createIndex('lastUsed', 'lastUsed', { unique: false });
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            db.close();
            convertedCacheDbPromise = null;
          };
          resolve(db);
        };
        request.onerror = () => reject(request.error || new Error('Could not open local video cache.'));
        request.onblocked = () => reject(new Error('The local video cache is busy in another tab.'));
      }).catch(error => {
        convertedCacheDbPromise = null;
        throw error;
      });
    }
    return convertedCacheDbPromise;
  }

  function idbTransactionDone(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Local cache transaction failed.'));
      transaction.onabort = () => reject(transaction.error || new Error('Local cache transaction was cancelled.'));
    });
  }

  function idbRequestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Local cache request failed.'));
    });
  }

  // Fast two-phase lookup: checks only the tiny `metadata` store in `readonly`
  // mode so normal native MP4/song playback never takes a write lock or touches
  // the blob store on a cache miss.
  async function getCachedConvertedVideo(movie) {
    try {
      const db = await openConvertedCache();
      const key = convertedCacheKey(movie);

      const metaTx = db.transaction(CONVERTED_CACHE_META_STORE, 'readonly');
      const metaDone = idbTransactionDone(metaTx);
      const meta = await idbRequestResult(metaTx.objectStore(CONVERTED_CACHE_META_STORE).get(key));
      await metaDone;
      if (!meta || !(Number(meta.size) > 0)) return null;

      const videoTx = db.transaction(
        [CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE],
        'readwrite'
      );
      const videoDone = idbTransactionDone(videoTx);
      const record = await idbRequestResult(videoTx.objectStore(CONVERTED_CACHE_VIDEO_STORE).get(key));
      let cachedBlob = null;

      if (record?.blob instanceof Blob && record.blob.size) {
        cachedBlob = record.blob;
        videoTx.objectStore(CONVERTED_CACHE_META_STORE).put({
          ...meta,
          key,
          size: record.blob.size,
          lastUsed: Date.now(),
          title: movie.title || meta.title || 'CloudPlayer video'
        });
      } else {
        // Stale metadata without blob; remove it cleanly
        videoTx.objectStore(CONVERTED_CACHE_META_STORE).delete(key);
        videoTx.objectStore(CONVERTED_CACHE_VIDEO_STORE).delete(key);
      }

      await videoDone;
      return cachedBlob ? { blob: cachedBlob, strategy: meta.strategy || 'cached' } : null;
    } catch (error) {
      console.warn('CloudPlayer local converted-video cache could not be read:', error);
      return null;
    }
  }

  async function deleteCachedConvertedVideo(movie) {
    try {
      const db = await openConvertedCache();
      const key = convertedCacheKey(movie);
      const tx = db.transaction([CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE], 'readwrite');
      const done = idbTransactionDone(tx);
      tx.objectStore(CONVERTED_CACHE_VIDEO_STORE).delete(key);
      tx.objectStore(CONVERTED_CACHE_META_STORE).delete(key);
      await done;
      updateCompatCacheStatus();
      return true;
    } catch (error) {
      console.warn('CloudPlayer could not delete cached copy:', error);
      return false;
    }
  }

  async function clearAllConvertedCache() {
    const db = await openConvertedCache();
    const tx = db.transaction([CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE], 'readwrite');
    const done = idbTransactionDone(tx);
    tx.objectStore(CONVERTED_CACHE_VIDEO_STORE).clear();
    tx.objectStore(CONVERTED_CACHE_META_STORE).clear();
    await done;
    updateCompatCacheStatus();
  }

  async function trimConvertedVideoCache(db, targetBytes = MAX_CONVERTED_CACHE_BYTES, excludeKey = '') {
    const readTx = db.transaction(CONVERTED_CACHE_META_STORE, 'readonly');
    const readDone = idbTransactionDone(readTx);
    const records = await idbRequestResult(readTx.objectStore(CONVERTED_CACHE_META_STORE).getAll());
    await readDone;

    let totalBytes = records.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
    if (totalBytes <= targetBytes) return 0;

    records.sort((a, b) => (Number(a.lastUsed) || 0) - (Number(b.lastUsed) || 0));
    const removeKeys = [];
    for (const record of records) {
      if (totalBytes <= targetBytes) break;
      if (excludeKey && record.key === excludeKey) continue;
      removeKeys.push(record.key);
      totalBytes -= Number(record.size) || 0;
    }

    if (!removeKeys.length) return 0;
    const deleteTx = db.transaction(
      [CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE],
      'readwrite'
    );
    const deleteDone = idbTransactionDone(deleteTx);
    const videos = deleteTx.objectStore(CONVERTED_CACHE_VIDEO_STORE);
    const metadata = deleteTx.objectStore(CONVERTED_CACHE_META_STORE);
    removeKeys.forEach(key => {
      videos.delete(key);
      metadata.delete(key);
    });
    await deleteDone;
    return removeKeys.length;
  }

  async function evictOldestEntriesForSpace(db, neededBytes, excludeKey = '') {
    const readTx = db.transaction(CONVERTED_CACHE_META_STORE, 'readonly');
    const readDone = idbTransactionDone(readTx);
    const records = await idbRequestResult(readTx.objectStore(CONVERTED_CACHE_META_STORE).getAll());
    await readDone;

    const sorted = records
      .filter(r => r.key !== excludeKey)
      .sort((a, b) => (Number(a.lastUsed) || 0) - (Number(b.lastUsed) || 0));

    let freed = 0;
    const removeKeys = [];
    for (const record of sorted) {
      if (freed >= neededBytes) break;
      removeKeys.push(record.key);
      freed += Number(record.size) || 0;
    }
    if (!removeKeys.length) return false;

    const deleteTx = db.transaction(
      [CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE],
      'readwrite'
    );
    const deleteDone = idbTransactionDone(deleteTx);
    removeKeys.forEach(key => {
      deleteTx.objectStore(CONVERTED_CACHE_VIDEO_STORE).delete(key);
      deleteTx.objectStore(CONVERTED_CACHE_META_STORE).delete(key);
    });
    await deleteDone;
    return true;
  }

  async function saveConvertedVideoToCache(movie, blob, strategy = 'converted') {
    if (!(blob instanceof Blob) || !blob.size) return false;
    if (blob.size > MAX_CACHED_VIDEO_BYTES) {
      toast(`Converted copy (${formatBytes(blob.size)}) is too large to cache locally.`);
      return false;
    }

    // Best-effort quota pre-check before writing
    try {
      if (navigator.storage?.estimate) {
        const { quota, usage } = await navigator.storage.estimate();
        if (Number.isFinite(quota) && Number.isFinite(usage)) {
          const available = quota - usage;
          if (available < blob.size * 1.1) {
            const db = await openConvertedCache();
            await evictOldestEntriesForSpace(db, blob.size * 1.15 - Math.max(0, available), convertedCacheKey(movie));
          }
        }
      }
    } catch (_) { /* Continue and let IDB report real quota status. */ }

    const db = await openConvertedCache();
    const key = convertedCacheKey(movie);
    const metaRecord = {
      key,
      size: blob.size,
      lastUsed: Date.now(),
      title: movie.title || 'CloudPlayer video',
      strategy
    };

    const writeOnce = async () => {
      const tx = db.transaction(
        [CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE],
        'readwrite'
      );
      const done = idbTransactionDone(tx);
      tx.objectStore(CONVERTED_CACHE_VIDEO_STORE).put({ key, blob });
      tx.objectStore(CONVERTED_CACHE_META_STORE).put(metaRecord);
      await done;
    };

    try {
      await writeOnce();
    } catch (error) {
      const quotaExceeded =
        error?.name === 'QuotaExceededError' || /quota|storage full/i.test(describeError(error));
      if (!quotaExceeded) throw error;

      // Evict oldest cached items incrementally (instead of wiping all) and retry once.
      const evicted = await evictOldestEntriesForSpace(db, blob.size * 1.25, key).catch(() => false);
      if (!evicted) {
        toast('Browser storage is full — compatible copy could not be cached.');
        return false;
      }
      await writeOnce();
    }

    await trimConvertedVideoCache(db, MAX_CONVERTED_CACHE_BYTES, key).catch(error => {
      console.warn('CloudPlayer cache cleanup could not finish:', error);
    });
    updateCompatCacheStatus();
    return true;
  }

  async function updateCompatCacheStatus() {
    const statusEl = $('compatCacheStatus');
    const detailEl = $('compatCacheDetail');
    const clearBtn = $('clearCompatCache');
    if (!statusEl) return;

    try {
      const db = await openConvertedCache();
      const tx = db.transaction(CONVERTED_CACHE_META_STORE, 'readonly');
      const done = idbTransactionDone(tx);
      const records = await idbRequestResult(tx.objectStore(CONVERTED_CACHE_META_STORE).getAll());
      await done;

      const count = records.length;
      const totalBytes = records.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
      statusEl.textContent = count
        ? `${count} cached file${count === 1 ? '' : 's'} (${formatBytes(totalBytes)})`
        : 'Local compatibility cache is empty';
      if (detailEl) {
        detailEl.textContent = `Max ${formatBytes(MAX_CONVERTED_CACHE_BYTES)} total (${formatBytes(MAX_CACHED_VIDEO_BYTES)} per file)`;
      }
      if (clearBtn) clearBtn.disabled = count === 0;
    } catch (error) {
      statusEl.textContent = 'Local cache unavailable';
      if (detailEl) detailEl.textContent = describeError(error);
      if (clearBtn) clearBtn.disabled = true;
    }
  }

  /* ========================================================================
     Library State, History & Favourites
     ======================================================================== */
  function movieKey(movie) {
    return movie.driveId ? `drive:${movie.driveId}` : `url:${movie.url}`;
  }

  function positionKey(movie) {
    return `cp_pos_${encodeURIComponent(movieKey(movie))}`;
  }

  function getPosition(movie) {
    const current = localStorage.getItem(positionKey(movie));
    if (current != null) return Number(current || 0);
    if (movie.url) {
      return Number(localStorage.getItem(`cp_pos_${encodeURIComponent(movie.url)}`) || 0);
    }
    return 0;
  }

  function mediaCurrentTime() {
    if (usingStreamPlayer && activeStreamPlayer) return activeStreamPlayer.getCurrentTime();
    return Number.isFinite(video.currentTime) ? video.currentTime : 0;
  }

  function mediaDuration() {
    if (usingStreamPlayer && activeStreamPlayer) return activeStreamPlayer.getDuration();
    return Number.isFinite(video.duration) ? video.duration : 0;
  }

  function mediaIsPaused() {
    if (usingStreamPlayer && activeStreamPlayer) return activeStreamPlayer.isPaused();
    return video.paused;
  }

  function mediaTogglePlay() {
    if (!currentMovie) return toast('Choose a movie first.');
    if (usingStreamPlayer && activeStreamPlayer) {
      if (activeStreamPlayer.isPaused()) activeStreamPlayer.play().catch(err => toast(describeError(err)));
      else activeStreamPlayer.pause();
      return;
    }
    if (video.paused) video.play().catch(() => toast('Playback could not start.'));
    else video.pause();
  }

  function mediaSeekTo(targetTime) {
    const dur = mediaDuration();
    const clamped = dur > 0 ? Math.max(0, Math.min(dur, targetTime)) : Math.max(0, targetTime);
    if (usingStreamPlayer && activeStreamPlayer) {
      activeStreamPlayer.seek(clamped).catch(err => toast(describeError(err)));
      return;
    }
    video.currentTime = clamped;
  }

  function mediaSkip(delta) {
    const dur = mediaDuration();
    const next = mediaCurrentTime() + delta;
    if (dur > 0) mediaSeekTo(Math.max(0, Math.min(dur, next)));
    else if (delta < 0) mediaSeekTo(Math.max(0, next));
  }

  function savePosition(force = false) {
    if (!currentMovie) return;
    if (usingStreamPlayer && !force) {
      const now = performance.now();
      if (now - lastSavedStreamAt < 1500) return;
      lastSavedStreamAt = now;
    }
    const cur = mediaCurrentTime();
    const dur = mediaDuration();
    if (!Number.isFinite(cur)) return;
    const ended = usingStreamPlayer
      ? Boolean(activeStreamPlayer?.ended || (dur > 0 && cur >= dur - 2))
      : video.ended;
    if (ended || cur < 3) {
      localStorage.removeItem(positionKey(currentMovie));
    } else {
      localStorage.setItem(positionKey(currentMovie), String(cur));
    }
  }

  function getHistory() {
    return readJSON('cp_history', []);
  }

  function remember(movie) {
    const key = movieKey(movie);
    const history = getHistory().filter(item => item.key !== key && item.url !== movie.url);
    history.unshift({ key, url: movie.url || '', title: movie.title, last: Date.now() });
    writeJSON('cp_history', history.slice(0, 100));
  }

  function isFavourite(movie) {
    const key = movieKey(movie);
    return favourites.includes(key) || (movie.url && favourites.includes(movie.url));
  }

  function toggleFavourite(movie) {
    if (!movie) return;
    const key = movieKey(movie);
    if (isFavourite(movie)) {
      favourites = favourites.filter(value => value !== key && value !== movie.url);
    } else {
      favourites.push(key);
    }
    writeJSON('cp_favourites', favourites);
    updateHeart();
    render();
  }

  function setPage(name) {
    document.querySelectorAll('.page').forEach(page => {
      page.classList.toggle('active', page.id === `page-${name}`);
    });
    document.querySelectorAll('#nav button').forEach(button => {
      button.classList.toggle('active', button.dataset.page === name);
    });
    const titles = {
      home: 'Home',
      movies: 'Movies',
      continue: 'Continue Watching',
      recent: 'Recently Added',
      favourites: 'Favourites',
      history: 'Playback History',
      settings: 'Settings',
      player: 'Now Playing'
    };
    $('topTitle').textContent = titles[name] || name;
    $('sidebar').classList.remove('open');
    $('backdrop').classList.remove('show');
    requestAnimationFrame(moveNavPill);
    if (name === 'player' && !currentMovie) {
      toast('Choose a movie from your library first.');
    }
    if (name === 'settings') {
      updateCompatCacheStatus();
    }
  }

  function movieCard(movie) {
    const card = document.createElement('article');
    card.className = 'movie-card';
    const percent = movie.duration
      ? Math.min(100, getPosition(movie) / movie.duration * 100)
      : 0;
    card.innerHTML = `<div class="poster"><span class="poster-mark">▶</span>${
      percent > 0 ? `<div class="resume-bar" style="width:${percent}%"></div>` : ''
    }</div><h3></h3><p></p>`;
    card.querySelector('h3').textContent = movie.title;
    card.querySelector('p').textContent = `${movie.source || 'Movie'}${isFavourite(movie) ? '  ♥' : ''}`;
    card.addEventListener('click', () => playMovie(movie));
    return card;
  }

  function fillGrid(id, list, emptyMessage = 'Nothing here yet.') {
    const root = $(id);
    if (!root) return;
    root.replaceChildren();
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = emptyMessage;
      root.appendChild(empty);
      return;
    }
    list.forEach(movie => root.appendChild(movieCard(movie)));
  }

  function continueMovies() {
    const history = getHistory();
    return movies
      .filter(movie => getPosition(movie) > 0)
      .sort((a, b) => {
        const aLast = history.find(item => item.key === movieKey(a))?.last || 0;
        const bLast = history.find(item => item.key === movieKey(b))?.last || 0;
        return bLast - aLast;
      });
  }

  function historyMovies() {
    const byKey = new Map(movies.map(movie => [movieKey(movie), movie]));
    return getHistory()
      .map(item => byKey.get(item.key) || movies.find(movie => movie.url === item.url))
      .filter(Boolean);
  }

  function render() {
    const recent = [...movies].sort((a, b) => (b.created || 0) - (a.created || 0));
    const continuing = continueMovies();

    $('statMovies').textContent = movies.length;
    $('statContinue').textContent = continuing.length;
    $('statRecent').textContent = Math.min(10, recent.length);

    fillGrid('homeContinue', continuing.slice(0, 6), 'No movies in progress yet.');
    fillGrid('homeRecent', recent.slice(0, 6), 'Your recently added movies will appear here.');
    fillGrid('homeMovies', movies.slice(0, 6), 'Connect Google Drive to load your movies.');
    fillGrid('continueGrid', continuing, 'Start watching a movie to see it here.');
    fillGrid('recentGrid', recent, 'Your library is empty.');
    fillGrid('favouritesGrid', movies.filter(isFavourite), 'Tap the heart while playing a movie to add it to Favourites.');
    fillGrid('historyGrid', historyMovies(), 'Your playback history will appear here.');

    renderAll();
    renderManual();
    requestAnimationFrame(attachTilt);
  }

  function renderAll() {
    const query = $('movieSearch').value.trim().toLowerCase();
    let list = movies.filter(movie => movie.title.toLowerCase().includes(query));
    const sort = $('sortMovies').value;
    if (sort === 'az') list.sort((a, b) => a.title.localeCompare(b.title));
    if (sort === 'za') list.sort((a, b) => b.title.localeCompare(a.title));
    if (sort === 'new') list.sort((a, b) => (b.created || 0) - (a.created || 0));
    fillGrid(
      'allMovies',
      list,
      'No matching movies. Try another search or choose a different Drive folder.'
    );
    requestAnimationFrame(attachTilt);
  }

  function isOwnerAccount(email = accountEmail) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return false;
    if (Array.isArray(CONFIG.ADMIN_EMAILS) && CONFIG.ADMIN_EMAILS.length > 0) {
      return CONFIG.ADMIN_EMAILS.map(v => String(v || '').trim().toLowerCase()).includes(normalized);
    }
    const allowed = Array.isArray(CONFIG.ALLOWED_EMAILS)
      ? CONFIG.ALLOWED_EMAILS.map(v => String(v || '').trim().toLowerCase()).filter(Boolean)
      : [];
    // By default, the first email in ALLOWED_EMAILS is the main library owner.
    return allowed.length > 0 && normalized === allowed[0];
  }

  function extractFolderId(rawValue) {
    const raw = String(rawValue || '').trim();
    if (!raw || raw.toUpperCase().startsWith('YOUR_')) return '';
    // Allow either bare folder ID or a full Google Drive folder URL
    const urlMatch = raw.match(/\/folders\/([A-Za-z0-9_-]+)/);
    if (urlMatch) return urlMatch[1];
    const idParam = raw.match(/[?&]id=([A-Za-z0-9_-]+)/);
    if (idParam) return idParam[1];
    return raw.split(/[?#]/)[0].trim();
  }

  function hasSharedMoviesFolder() {
    const id = extractFolderId(CONFIG.MOVIES_FOLDER_ID);
    return Boolean(id && id !== 'root');
  }

  function isViewerLocked() {
    return Boolean(driveConnected && accountEmail && !isOwnerAccount(accountEmail) && hasSharedMoviesFolder());
  }

  function applyRoleAccessUI() {
    const locked = isViewerLocked();
    const selectBtn = $('selectFolder');
    if (selectBtn) selectBtn.hidden = locked;

    const help = $('driveHelp');
    if (help && driveConnected && locked) {
      help.textContent =
        'Viewer access: this account is locked to the owner\'s shared Movies folder. Supported formats stream directly from Google Drive (including 3–6 GB+ MKV files and multi-language audio switching).';
    }
  }

  function enforceFolderForAccount() {
    if (isViewerLocked()) {
      const targetId = extractFolderId(CONFIG.MOVIES_FOLDER_ID);
      folderId = targetId;
      folderStack = [{ id: targetId, name: 'Movies' }];
      localStorage.setItem('cp_folder_id', targetId);
      writeJSON('cp_folder_stack', folderStack);
    }
    applyRoleAccessUI();
  }

  function setDriveStatus(message, connected = driveConnected) {
    $('driveAccountStatus').textContent = message;
    $('cloudStatus').textContent = connected ? '● Drive connected' : '● Drive not connected';
    const expired = !connected && message.toLowerCase().includes('expired');
    $('reconnectBanner').classList.toggle('show', expired);
    $('playerReconnectBanner')?.classList.toggle('show', expired);
  }

  function configReady() {
    const clientId = String(CONFIG.CLIENT_ID || '').trim();
    const allowed = Array.isArray(CONFIG.ALLOWED_EMAILS) && CONFIG.ALLOWED_EMAILS.some(value => {
      const email = String(value || '').trim();
      return email.includes('@') && !email.toUpperCase().startsWith('YOUR_');
    });

    const ok = Boolean(
      clientId &&
      !clientId.startsWith('YOUR_') &&
      clientId.endsWith('.apps.googleusercontent.com') &&
      allowed
    );

    $('driveConfigStatus').textContent = ok ? 'Configuration ready' : 'Complete config.js';
    $('driveConfigStatus').style.color = ok ? '#8bd6a1' : '#ffb36b';

    $('driveHelp').textContent = ok
      ? 'Connect Google Drive, then browse My Drive or Shared with me using the built-in folder browser. CloudPlayer streams MP4, MKV, MOV, WebM, AVI and M4V directly with HTTP Range seeking whenever supported by your browser. If a file genuinely needs compatibility help, it tries fast remuxing (-c copy) first, then selective stream re-encoding only when required. Converted copies are cached in IndexedDB for faster repeat playback.'
      : 'Before signing in, add your Google OAuth Web Client ID and at least one authorised Gmail address in config.js. Never add an OAuth Client Secret.';

    return ok;
  }

  /* ========================================================================
     External Script Loader & FFmpeg.wasm Engine (Cached & Cancellable)
     ======================================================================== */
  async function loadExternalScript(src, predicate, datasetKey) {
    if (predicate()) return;

    await new Promise((resolve, reject) => {
      let script = document.querySelector(`script[${datasetKey}]`);
      let settled = false;

      const finish = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          if (script && !predicate()) script.remove();
          reject(error);
        } else {
          resolve();
        }
      };

      const timer = setTimeout(
        () => finish(new Error(`Timed out loading required library: ${src}`)),
        25000
      );

      if (!script) {
        script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.defer = true;
        script.setAttribute(datasetKey, 'true');
        script.addEventListener('load', () => finish(), { once: true });
        script.addEventListener(
          'error',
          () => finish(new Error(`Could not load required library: ${src}`)),
          { once: true }
        );
        document.head.appendChild(script);
      } else if (predicate()) {
        finish();
      } else {
        script.addEventListener('load', () => finish(), { once: true });
        script.addEventListener(
          'error',
          () => finish(new Error(`Could not load required library: ${src}`)),
          { once: true }
        );
      }
    });

    if (!predicate()) {
      throw new Error(`The required library did not initialise: ${src}`);
    }
  }

  async function fetchAsBlobURL(url, mimeType, signal, onBytes = null) {
    let response;
    try {
      // Pinned immutable version URL (@0.12.10): allow browser HTTP cache
      // instead of forcing a ~31 MB re-download on every session.
      response = await fetch(url, { mode: 'cors', cache: 'force-cache', signal });
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new Error(
        `Could not reach the FFmpeg asset CDN. Check your connection or CDN access. ${describeError(error)}`.trim()
      );
    }

    if (!response.ok) {
      throw new Error(`Could not download FFmpeg asset (${response.status}): ${url}`);
    }

    const total = Number(response.headers.get('content-length')) || 0;
    let blob;
    if (response.body?.getReader && onBytes) {
      const reader = response.body.getReader();
      const chunks = [];
      let loaded = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.byteLength;
        onBytes(loaded, total);
      }
      blob = new Blob(chunks, { type: mimeType });
    } else {
      blob = await response.blob();
    }

    if (!blob.size) {
      throw new Error(`The FFmpeg asset is empty: ${url}`);
    }

    const head = await blob.slice(0, 160).text().catch(() => '');
    if (/^\s*(<!doctype html|<html|<head|<body)/i.test(head)) {
      throw new Error(`The CDN returned an HTML page instead of an FFmpeg file: ${url}`);
    }

    const objectUrl = URL.createObjectURL(blob);
    ffmpegResourceUrls.push(objectUrl);
    return objectUrl;
  }

  function terminateFFmpegInstance() {
    if (ffmpegInstance) {
      try { ffmpegInstance.terminate(); } catch (_) { /* ignore */ }
      ffmpegInstance = null;
    }
    ffmpegLoadPromise = null;
  }

  function cancelActiveConversion(reason = 'Cancelled by user.') {
    if (activeProbeController) {
      try { activeProbeController.abort(); } catch (_) { /* ignore */ }
      activeProbeController = null;
    }
    if (!activeConversion) return;
    const conv = activeConversion;
    activeConversion = null;
    try { conv.abortController.abort(new Error(reason)); } catch (_) { /* ignore */ }
    if (conv.engineRunning) {
      // Single-threaded FFmpeg.wasm exec() cannot abort cooperatively; terminate
      // its worker so a new movie can proceed cleanly without blocking.
      terminateFFmpegInstance();
    }
  }

  async function ensureFFmpeg(signal) {
    if (ffmpegInstance) return ffmpegInstance;
    if (ffmpegLoadPromise) return ffmpegLoadPromise;

    ffmpegLoadPromise = (async () => {
      const cancelAction = [{ label: 'Cancel', onClick: () => cancelCurrentPlaybackAction() }];
      showLoading(true, 'Loading FFmpeg compatibility engine (cached after first use)…', {
        stage: 'Loading FFmpeg',
        indeterminate: true,
        actions: cancelAction
      });

      await loadExternalScript(
        `${FFMPEG_PACKAGE_BASE}/ffmpeg.min.js`,
        () => Boolean(window.FFmpegWASM?.FFmpeg),
        'data-cloudplayer-ffmpeg'
      );

      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

      let wasmLoaded = 0;
      let wasmTotal = 0;
      const [coreURL, wasmURL, classWorkerURL] = await Promise.all([
        fetchAsBlobURL(`${FFMPEG_CORE_BASE}/ffmpeg-core.js`, 'text/javascript', signal),
        fetchAsBlobURL(`${FFMPEG_CORE_BASE}/ffmpeg-core.wasm`, 'application/wasm', signal, (loaded, total) => {
          wasmLoaded = loaded;
          wasmTotal = total;
          const pct = total > 0 ? Math.min(100, (loaded / total) * 100) : null;
          showLoading(true, 'Downloading FFmpeg WebAssembly core…', {
            stage: 'Loading FFmpeg',
            percent: pct,
            indeterminate: !total,
            meta: total > 0
              ? `${formatBytes(loaded)} / ${formatBytes(total)} (${Math.round(pct)}%)`
              : formatBytes(loaded),
            actions: cancelAction
          });
        }),
        fetchAsBlobURL(`${FFMPEG_PACKAGE_BASE}/814.ffmpeg.js`, 'text/javascript', signal)
      ]);

      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

      showLoading(true, 'Initialising FFmpeg worker…', {
        stage: 'Loading FFmpeg',
        indeterminate: true,
        meta: wasmTotal > 0 ? `Core loaded (${formatBytes(wasmLoaded)})` : '',
        actions: cancelAction
      });

      const engine = new window.FFmpegWASM.FFmpeg();

      engine.on('log', ({ message }) => {
        if (!message) return;
        const line = String(message);
        ffmpegLogTail.push(line);
        if (ffmpegLogTail.length > 40) ffmpegLogTail.shift();
        ffmpegExecLog.push(line);
        if (ffmpegExecLog.length > 200) ffmpegExecLog.shift();
      });

      engine.on('progress', ({ progress, time }) => {
        if (!activeConversion || !activeConversion.engineRunning) return;
        if (!ffmpegCurrentStage || ffmpegCurrentStage === 'Inspecting streams') return;

        let pct = null;
        if (Number.isFinite(time) && time > 0 && ffmpegDurationHint > 0) {
          pct = Math.max(0, Math.min(100, ((time / 1000000) / ffmpegDurationHint) * 100));
        } else if (Number.isFinite(progress) && progress >= 0 && progress <= 1.2) {
          pct = Math.max(0, Math.min(100, progress * 100));
        }

        const timeMeta = Number.isFinite(time) && time > 0 && ffmpegDurationHint > 0
          ? `${fmt(time / 1000000)} / ${fmt(ffmpegDurationHint)}`
          : '';

        showLoading(true, `${ffmpegCurrentStage}…${pct != null ? ` ${Math.round(pct)}%` : ''}`, {
          stage: ffmpegCurrentStage,
          percent: pct,
          indeterminate: pct == null,
          meta: timeMeta,
          actions: [{ label: 'Cancel', onClick: () => cancelCurrentPlaybackAction() }]
        });
      });

      await engine.load({ coreURL, wasmURL, classWorkerURL });

      ffmpegInstance = engine;
      return engine;
    })().catch(error => {
      ffmpegLoadPromise = null;
      ffmpegInstance = null;
      if (isAbortError(error)) throw error;
      const detail = describeError(error);
      console.error('CloudPlayer FFmpeg initialisation failed:', error);
      throw new Error(
        `The compatibility engine could not start: ${detail || 'Unknown FFmpeg initialisation error.'}`
      );
    });

    return ffmpegLoadPromise;
  }

  /* ========================================================================
     Stream Error Classification & 1-Byte Range Probe
     ======================================================================== */
  function isAuthExpiredNow() {
    return Boolean(currentMovie?.driveId && (!token || tokenExpiry <= Date.now() + 10000));
  }

  function recordStreamEvent(eventData) {
    if (!eventData || !eventData.fileId) return;
    lastStreamEvents.set(eventData.fileId, {
      type: eventData.type,
      status: Number(eventData.status) || 0,
      reason: eventData.reason || '',
      message: eventData.message || '',
      at: Date.now()
    });
  }

  function getRecentStreamEvent(fileId) {
    if (!fileId) return null;
    const evt = lastStreamEvents.get(fileId);
    if (!evt) return null;
    if (Date.now() - evt.at > 15000) {
      lastStreamEvents.delete(fileId);
      return null;
    }
    return evt;
  }

  function showPlaybackFailure(movie, stage, message, options = {}) {
    const actions = [];
    if (options.showReconnect) {
      actions.push({
        label: 'Reconnect / Refresh Session',
        primary: true,
        onClick: () => signIn('')
      });
    }
    if (options.showClearCache) {
      actions.push({
        label: 'Delete cached copy & retry',
        primary: true,
        onClick: async () => {
          await deleteCachedConvertedVideo(movie);
          playMovie(movie, { skipCache: true });
        }
      });
    }
    if (options.showRetry !== false) {
      actions.push({
        label: 'Retry',
        onClick: () => playMovie(movie, { skipCache: Boolean(options.skipCacheOnRetry) })
      });
    }
    if (movie?.driveId) {
      actions.push({
        label: 'Open in Google Drive',
        onClick: () => window.open(`https://drive.google.com/file/d/${encodeURIComponent(movie.driveId)}/view`, '_blank', 'noopener,noreferrer')
      });
    }
    showLoading(true, message, {
      stage,
      showSpinner: false,
      actions
    });
  }

  // Runs a lightweight 1-byte Range probe before ever launching FFmpeg so
  // ordinary HTTP/auth/SW/network failures are NEVER misdiagnosed as codec errors.
  async function probeStreamBeforeConversion(movie, requestedVersion) {
    if (movie.driveId) {
      const recent = getRecentStreamEvent(movie.driveId);
      if (recent?.type === 'CP_STREAM_AUTH_REQUIRED' || recent?.status === 401) {
        return { ok: false, kind: 'auth', message: 'Google session expired. Reconnect to continue playback.' };
      }
      if (recent && recent.status >= 400) {
        return { ok: false, kind: 'http', status: recent.status, message: recent.message || `Google Drive returned HTTP ${recent.status}.` };
      }
    }

    if (activeProbeController) {
      try { activeProbeController.abort(); } catch (_) { /* ignore */ }
    }
    const controller = new AbortController();
    activeProbeController = controller;
    const timer = setTimeout(() => controller.abort(), 8000);
  

    try {
      const response = await fetch(buildProbeUrl(movie.url), {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        cache: 'no-store',
        signal: controller.signal
      });

      if (requestedVersion !== playbackVersion) {
        return { ok: false, kind: 'cancelled' };
      }

      if (response.status === 401) {
        return { ok: false, kind: 'auth', message: 'Google session expired (HTTP 401). Reconnect to continue playback.' };
      }

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      const fromCloudPlayerSw = response.headers.get('X-CloudPlayer-Stream') === '1';

      if (movie.driveId && !fromCloudPlayerSw && /text\/html/i.test(contentType)) {
        return {
          ok: false,
          kind: 'sw',
          message: 'Direct streaming Service Worker is not controlling this page yet. Refresh the page once and try again.'
        };
      }

      if (!response.ok) {
        const status = response.status;
        const message =
          status === 403 ? 'Google Drive denied access or download quota was exceeded (HTTP 403).' :
          status === 404 ? 'This file could not be found (HTTP 404).' :
          status === 429 ? 'Too many requests to Google Drive (HTTP 429). Please wait and retry.' :
          `Stream request failed with HTTP ${status}.`;
        return { ok: false, kind: 'http', status, message };
      }

      if (/text\/html|application\/json/.test(contentType)) {
        return {
          ok: false,
          kind: 'unexpected-body',
          message: 'Google Drive returned a web page or error message instead of video data.'
        };
      }

      // Immediately cancel body so we never pull more than the probe check
      try { await response.body?.cancel(); } catch (_) { /* ignore */ }

      const totalFromRange = (() => {
        const cr = response.headers.get('content-range') || '';
        const match = cr.match(/\/(\d+)\s*$/);
        if (match) return Number(match[1]);
        return Number(response.headers.get('content-length')) || Number(movie.size) || 0;
      })();

      return { ok: true, size: totalFromRange, contentType };
    } catch (error) {
      if (requestedVersion !== playbackVersion) {
        return { ok: false, kind: 'cancelled' };
      }
      if (error?.name === 'AbortError') {
        return { ok: false, kind: 'network', message: 'Timed out reaching the video stream. Check your connection and retry.' };
      }
      return {
        ok: false,
        kind: movie.driveId ? 'network' : 'cors',
        message: movie.driveId
          ? `Could not reach Google Drive stream. Check your connection and retry. (${describeError(error)})`
          : 'This external video URL blocked browser access (CORS) or failed to load, so compatibility conversion cannot run.'
      };
    } finally {
      clearTimeout(timer);
      if (activeProbeController === controller) activeProbeController = null;
    }
  }

  /* ========================================================================
     Stream Inspection & Smart Multi-Tier Conversion Planning
     ======================================================================== */
  function parseFFmpegDuration(logText) {
    const match = logText.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (!match) return 0;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }

  function parseFFmpegStreams(logText) {
    const durationSec = parseFFmpegDuration(logText);
    const inputMatch = logText.match(/Input #\d+,\s*([^,:\n]+(?:,[^,:\n]+)*)\s*,/);
    const container = inputMatch ? inputMatch[1].trim().toLowerCase() : '';

    const videoStreams = [];
    const audioStreams = [];
    const lines = logText.split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      const vMatch = line.match(/^Stream #(\d+:\d+)(?:\([^)]*\))?:\s*Video:\s*([A-Za-z0-9_.-]+)(?:\s*\(([^)]*)\))?(.*)$/i);
      if (vMatch) {
        const rest = `${vMatch[3] || ''} ${vMatch[4] || ''}`.toLowerCase();
        const pixMatch = rest.match(/\b(yuv420p10le|yuv420p12le|yuv422p10le|yuv444p|yuv422p|yuv420p|yuvj420p|nv12|rgb24|bgra|argb|pal8|gray)\b/);
        videoStreams.push({
          map: vMatch[1],
          codec: vMatch[2].toLowerCase(),
          profile: (vMatch[3] || '').toLowerCase(),
          pixFmt: pixMatch ? pixMatch[1] : '',
          attachedPic: /\(attached pic\)/i.test(line)
        });
        continue;
      }

      const aMatch = line.match(/^Stream #(\d+:\d+)(?:\([^)]*\))?:\s*Audio:\s*([A-Za-z0-9_.-]+)(?:\s*\(([^)]*)\))?(.*)$/i);
      if (aMatch) {
        const rest = aMatch[4] || '';
        let channels = 0;
        if (/\bmono\b/i.test(rest)) channels = 1;
        else if (/\bstereo\b/i.test(rest)) channels = 2;
        else {
          const chMatch = rest.match(/\b(\d+)\.(\d+)\b/);
          if (chMatch) channels = Number(chMatch[1]) + Number(chMatch[2]);
          else {
            const numCh = rest.match(/\b(\d+)\s+channels?\b/i);
            if (numCh) channels = Number(numCh[1]);
          }
        }
        audioStreams.push({
          map: aMatch[1],
          codec: aMatch[2].toLowerCase(),
          profile: (aMatch[3] || '').toLowerCase(),
          channels
        });
      }
    }

    return { container, durationSec, videoStreams, audioStreams };
  }

  function isVideoCodecMp4CopySafe(vStream) {
    if (!vStream) return false;
    const c = vStream.codec;
    if (c === 'h264' || c === 'avc1') {
      // 10-bit / 4:2:2 / 4:4:4 H.264 profiles break most browser decoders
      if (/10|422|444/.test(vStream.profile) || /10le|422p|444p/.test(vStream.pixFmt)) {
        return false;
      }
      return true;
    }
    if (c === 'hevc' || c === 'h265' || c === 'hev1' || c === 'hvc1') {
      return Boolean(video.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"'));
    }
    if (c === 'vp9' || c === 'vp09') {
      return Boolean(video.canPlayType('video/mp4; codecs="vp09.00.10.08"'));
    }
    if (c === 'av1' || c === 'av01') {
      return Boolean(video.canPlayType('video/mp4; codecs="av01.0.05M.08"'));
    }
    return false;
  }

  function isAudioCodecMp4CopySafe(aStream) {
    if (!aStream) return false;
    const c = aStream.codec;
    if (c === 'aac') return true;
    if (c === 'mp3') return Boolean(video.canPlayType('audio/mpeg'));
    if (c === 'opus') return Boolean(video.canPlayType('audio/mp4; codecs="opus"'));
    return false;
  }

  function buildConversionPlan(info) {
    const realVideos = info.videoStreams.filter(v => !v.attachedPic);
    const primaryVideo = realVideos[0] || null;
    const primaryAudio = info.audioStreams[0] || null;

    const vSafe = isVideoCodecMp4CopySafe(primaryVideo);
    const aSafe = !primaryAudio || isAudioCodecMp4CopySafe(primaryAudio);
    const mapArgs = [];
    if (primaryVideo) mapArgs.push('-map', primaryVideo.map);
    if (primaryAudio) mapArgs.push('-map', primaryAudio.map);
    if (!mapArgs.length) mapArgs.push('-map', '0:v:0?', '-map', '0:a:0?');

    const baseArgs = ['-hide_banner', '-y', '-i'];
    const plan = [];

    // Audio-only file (e.g., song in .mp4/.m4v/.mkv/.webm without video track)
    if (!primaryVideo && primaryAudio) {
      if (isAudioCodecMp4CopySafe(primaryAudio)) {
        plan.push({
          id: 'remux-audio',
          stage: 'Remuxing audio (fast copy)',
          summary: `Copying ${primaryAudio.codec.toUpperCase()} stream into fast-start MP4`,
          buildArgs: (inP, outP) => [
            ...baseArgs, inP, '-map', primaryAudio.map, '-vn', '-sn', '-dn',
            '-c:a', 'copy', '-movflags', '+faststart', '-f', 'mp4', outP
          ]
        });
      }
      plan.push({
        id: 'encode-audio-only',
        stage: 'Converting audio',
        summary: `Converting ${primaryAudio.codec.toUpperCase()} audio to AAC`,
        buildArgs: (inP, outP) => [
          ...baseArgs, inP, '-map', primaryAudio.map, '-vn', '-sn', '-dn',
          '-c:a', 'aac', '-b:a', '192k',
          ...(primaryAudio.channels > 2 ? ['-ac', '2'] : []),
          '-movflags', '+faststart', '-f', 'mp4', outP
        ]
      });
      return plan;
    }

    // Tier 1: ALWAYS test fast remux (-c copy) first whenever we have a video stream
    // (or container mismatch like H.264/AAC in MKV/MOV/AVI/M4V). Takes ~1-2 seconds!
    if (vSafe && aSafe) {
      plan.push({
        id: 'remux',
        stage: 'Remuxing (fast copy)',
        summary: `Copying ${primaryVideo?.codec?.toUpperCase() || 'video'}${primaryAudio ? ` + ${primaryAudio.codec.toUpperCase()}` : ''} into MP4 without re-encoding`,
        buildArgs: (inP, outP) => [
          ...baseArgs, inP, ...mapArgs, '-sn', '-dn',
          '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', outP
        ]
      });
    }

    // Tier 2: Copy video, re-encode audio only (20x-50x faster than full re-encode!)
    if (primaryVideo && vSafe && primaryAudio && !aSafe) {
      plan.push({
        id: 'audio-only',
        stage: 'Converting audio only',
        summary: `Keeping ${primaryVideo.codec.toUpperCase()} video, converting ${primaryAudio.codec.toUpperCase()} audio to AAC`,
        buildArgs: (inP, outP) => [
          ...baseArgs, inP, ...mapArgs, '-sn', '-dn',
          '-c:v', 'copy',
          '-c:a', 'aac', '-b:a', '160k',
          ...(primaryAudio.channels > 2 ? ['-ac', '2'] : []),
          '-movflags', '+faststart', '-f', 'mp4', outP
        ]
      });
    }

    // Tier 3: Re-encode video only, copy compatible audio
    if (primaryVideo && !vSafe && primaryAudio && aSafe) {
      plan.push({
        id: 'video-only',
        stage: 'Converting video',
        summary: `Converting ${primaryVideo.codec.toUpperCase()} video to H.264, keeping ${primaryAudio.codec.toUpperCase()} audio`,
        buildArgs: (inP, outP) => [
          ...baseArgs, inP, ...mapArgs, '-sn', '-dn',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
          '-pix_fmt', 'yuv420p',
          '-c:a', 'copy',
          '-threads', '1', '-movflags', '+faststart', '-f', 'mp4', outP
        ]
      });
    }

    // Safety remux fallback if stream inspection couldn't identify codecs cleanly
    if (!plan.length && (!primaryVideo || !info.container)) {
      plan.push({
        id: 'remux-probe',
        stage: 'Remuxing (fast copy)',
        summary: 'Trying fast container remux into MP4',
        buildArgs: (inP, outP) => [
          ...baseArgs, inP, '-map', '0:v:0?', '-map', '0:a:0?', '-sn', '-dn',
          '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', outP
        ]
      });
    }

    // Tier 4: Full compatibility encode (final fallback)
    if (primaryVideo || !primaryAudio) {
      plan.push({
        id: 'full-encode',
        stage: 'Converting video & audio',
        summary: 'Re-encoding to universally compatible H.264/AAC MP4',
        buildArgs: (inP, outP) => [
          ...baseArgs, inP, ...mapArgs, '-sn', '-dn',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
          '-pix_fmt', 'yuv420p',
          ...(primaryAudio ? ['-c:a', 'aac', '-b:a', '160k', ...(primaryAudio.channels > 2 ? ['-ac', '2'] : [])] : ['-an']),
          '-threads', '1', '-movflags', '+faststart', '-f', 'mp4', outP
        ]
      });
    }

    return plan;
  }

  /* ========================================================================
     Downloading Source Once (Streaming Reader with Live Byte Progress)
     ======================================================================== */
  async function downloadMovieForConversion(movie, signal, knownSize = 0) {
    const estBytes = Number(knownSize) || Number(movie.size) || 0;
    const estMiB = estBytes / (1024 * 1024);

    if (estBytes > MAX_CONVERSION_BYTES) {
      throw new Error(
        `This file is ${formatBytes(estBytes)} (over 1.8 GB). Browser conversion may exceed WebAssembly memory limits.`
      );
    }

    if (
      estMiB > CONFIRM_CONVERSION_MB &&
      !window.confirm(
        `This file is ${Math.round(estMiB)} MB. Browser compatibility processing can use substantial memory and may be slow. Continue?`
      )
    ) {
      throw new Error('Compatibility conversion was cancelled.');
    }

    const cancelAction = [{ label: 'Cancel', onClick: () => cancelCurrentPlaybackAction() }];
    showLoading(true, 'Downloading file from Google Drive…', {
      stage: 'Downloading',
      percent: estBytes > 0 ? 0 : null,
      indeterminate: estBytes <= 0,
      meta: estBytes > 0 ? `0 B / ${formatBytes(estBytes)}` : '',
      actions: cancelAction
    });

    let response;
    try {
      response = await fetch(movie.url, { method: 'GET', cache: 'no-store', signal });
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new Error(`Could not fetch the media stream. ${describeError(error)}`);
    }

    if (response.status === 401) {
      throw new Error('Google session expired (HTTP 401). Reconnect to continue.');
    }

    if (!response.ok) {
      let detail = '';
      try { detail = (await response.clone().text()).slice(0, 180); } catch (_) { /* ignore */ }
      throw new Error(`Media download returned HTTP ${response.status}. ${detail}`);
    }

    const contentType = (response.headers.get('content-type') || movie.mimeType || '').toLowerCase();
    if (/text\/html|application\/json/.test(contentType)) {
      const detail = (await response.text().catch(() => '')).slice(0, 180).replace(/\s+/g, ' ');
      throw new Error(`Google Drive returned a web page instead of media data. ${detail}`);
    }

    const total = Number(response.headers.get('content-length')) || estBytes || 0;
    if (total > MAX_CONVERSION_BYTES) {
      try { await response.body?.cancel(); } catch (_) { /* ignore */ }
      throw new Error(
        `This file is ${formatBytes(total)} (over 1.8 GB). Browser conversion may exceed WebAssembly memory limits.`
      );
    }

    let blob;
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      const chunks = [];
      let loaded = 0;
      let lastUiUpdate = 0;
      let sniffed = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (signal?.aborted) {
          try { await reader.cancel(); } catch (_) { /* ignore */ }
          throw new DOMException('Cancelled', 'AbortError');
        }
        chunks.push(value);
        loaded += value.byteLength;

        if (!sniffed && loaded >= 32) {
          sniffed = true;
          const headText = new TextDecoder().decode(chunks[0].slice(0, 160));
          if (/^\s*(<!doctype html|<html|<head|<body)/i.test(headText)) {
            try { await reader.cancel(); } catch (_) { /* ignore */ }
            throw new Error('Google Drive returned an HTML page instead of video data.');
          }
        }

        if (loaded > MAX_CONVERSION_BYTES) {
          try { await reader.cancel(); } catch (_) { /* ignore */ }
          throw new Error('File exceeded the 1.8 GB browser conversion limit.');
        }

        const now = performance.now();
        if (now - lastUiUpdate > 120) {
          lastUiUpdate = now;
          const pct = total > 0 ? Math.min(100, (loaded / total) * 100) : null;
          showLoading(true, 'Downloading file from Google Drive…', {
            stage: 'Downloading',
            percent: pct,
            indeterminate: !total,
            meta: total > 0
              ? `${formatBytes(loaded)} / ${formatBytes(total)} (${Math.round(pct)}%)`
              : formatBytes(loaded),
            actions: cancelAction
          });
        }
      }
      blob = new Blob(chunks, { type: contentType || 'application/octet-stream' });
    } else {
      blob = await response.blob();
    }

    if (!blob.size) {
      throw new Error('Google Drive returned an empty video file.');
    }

    const sizeMiB = blob.size / (1024 * 1024);
    if (
      !estBytes &&
      sizeMiB > CONFIRM_CONVERSION_MB &&
      !window.confirm(
        `This video is ${Math.round(sizeMiB)} MB. Browser conversion can use substantial memory and may be slow. Continue?`
      )
    ) {
      throw new Error('Compatibility conversion was cancelled.');
    }

    const originalName = String(movie.name || movie.title || 'cloudplayer-video')
      .replace(/[^a-zA-Z0-9._-]/g, '_');

    const inputName = /\.[a-z0-9]{2,5}$/i.test(originalName)
      ? originalName
      : `${originalName}.${fileExtension(movie.name || movie.title) || 'video'}`;

    return new File([blob], inputName, {
      type: contentType || blob.type || 'application/octet-stream'
    });
  }

  function clearLoadedMetaHandler() {
    if (activeLoadedMetaHandler) {
      video.removeEventListener('loadedmetadata', activeLoadedMetaHandler);
      activeLoadedMetaHandler = null;
    }
  }

  // Loads a Blob into <video> and resolves true when metadata loads, or false
  // if the browser rejects/fails to decode it (enabling automatic tier fallback).
  function tryPlayBlob(movie, blob, requestedVersion, sourceLabel = 'converted', fromCache = false) {
    return new Promise(resolve => {
      if (requestedVersion !== playbackVersion || currentMovie !== movie) {
        resolve(false);
        return;
      }

      clearLoadedMetaHandler();
      if (activeConvertedUrl) {
        URL.revokeObjectURL(activeConvertedUrl);
        activeConvertedUrl = '';
      }

      const objectUrl = URL.createObjectURL(blob);
      activeConvertedUrl = objectUrl;
      usingConvertedPlayback = true;
      activePlaybackSource = fromCache ? 'cache' : 'converted';

      let settled = false;
      const cleanup = () => {
        video.removeEventListener('loadedmetadata', onMeta);
        video.removeEventListener('error', onErr);
        clearTimeout(timeout);
        if (activeLoadedMetaHandler === onMeta) activeLoadedMetaHandler = null;
      };

      const onMeta = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (requestedVersion !== playbackVersion || currentMovie !== movie) {
          resolve(false);
          return;
        }
        applyAspectRatio($('aspectRatio').value, false);
        const saved = getPosition(movie);
        if (saved > 0 && Number.isFinite(video.duration) && saved < video.duration - 5) {
          video.currentTime = saved;
          toast(`Resumed at ${fmt(saved)}`);
        }
        $('duration').textContent = fmt(video.duration);
        showLoading(false);
        video.play().catch(() => {
          if (requestedVersion === playbackVersion) {
            toast(fromCache ? 'Saved copy is ready. Press Play to start.' : 'Compatible copy ready. Press Play to start.');
          }
        });
        resolve(true);
      };

      const onErr = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(false);
      };

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(false);
      }, 12000);

      activeLoadedMetaHandler = onMeta;
      video.addEventListener('loadedmetadata', onMeta, { once: true });
      video.addEventListener('error', onErr, { once: true });

      showLoading(true, fromCache ? 'Opening saved compatible copy…' : `Opening ${sourceLabel}…`, {
        stage: 'Opening playback',
        indeterminate: true
      });

      video.pause();
      video.src = objectUrl;
    });
  }

  function cancelCurrentPlaybackAction() {
    playbackVersion += 1;
    cancelActiveConversion('Cancelled by user.');
    destroyStreamPlayer();
    showPlaybackFailure(currentMovie, 'Cancelled', 'Playback processing was cancelled.', {
      showRetry: true,
      showReconnect: false
    });
    toast('Playback processing cancelled.');
  }

  async function convertForBrowserPlayback(movie, requestedVersion, knownSize = 0) {
    const key = movieKey(movie);

    // Prevent duplicate conversion jobs for the exact same playback attempt
    if (activeConversion && activeConversion.key === key && activeConversion.version === requestedVersion) {
      return;
    }

    // Cancel any previous movie's download/conversion cleanly
    if (activeConversion) {
      cancelActiveConversion('Switched to another video.');
    }

    const abortController = new AbortController();
    const job = { key, version: requestedVersion, abortController, engineRunning: false };
    activeConversion = job;
    ffmpegLogTail = [];
    ffmpegExecLog = [];
    ffmpegDurationHint = 0;

    let engine = null;
    let mounted = false;
    let inputPath = '';
    const tempOutputs = [];

    try {
      // 1. Download ONCE (reused for inspect, remux, and any fallback tier)
      const inputFile = await downloadMovieForConversion(movie, abortController.signal, knownSize);
      if (requestedVersion !== playbackVersion || abortController.signal.aborted) return;

      // 2. Load FFmpeg.wasm (browser-cached after first download)
      engine = await ensureFFmpeg(abortController.signal);
      if (requestedVersion !== playbackVersion || abortController.signal.aborted) return;

      await engine.createDir('/input').catch(() => {});
      await engine.createDir('/output').catch(() => {});
      inputPath = `/input/${inputFile.name}`;

      // WORKERFS avoids duplicating large source files inside the WASM heap.
      try {
        await engine.mount('WORKERFS', { files: [inputFile] }, '/input');
        mounted = true;
      } catch (mountError) {
        console.warn('WORKERFS mount unavailable; using memory copy:', mountError);
        await engine.writeFile(inputPath, new Uint8Array(await inputFile.arrayBuffer()));
      }

      if (requestedVersion !== playbackVersion || abortController.signal.aborted) return;

      // 3. Fast stream inspection (no output file)
      ffmpegCurrentStage = 'Inspecting streams';
      ffmpegExecLog = [];
      showLoading(true, 'Inspecting video and audio codecs…', {
        stage: 'Inspecting streams',
        indeterminate: true,
        actions: [{ label: 'Cancel', onClick: () => cancelCurrentPlaybackAction() }]
      });

      job.engineRunning = true;
      await engine.exec(['-hide_banner', '-i', inputPath]).catch(() => -1);
      job.engineRunning = false;

      if (requestedVersion !== playbackVersion || abortController.signal.aborted) return;

      const info = parseFFmpegStreams(ffmpegExecLog.join('\n'));
      ffmpegDurationHint = info.durationSec || movie.duration || 0;
      const plan = buildConversionPlan(info);

      let played = false;
      let lastErrorDetail = '';

      // 4. Execute plan in fastest-first order (remux -> audio-only -> video-only -> full encode)
      for (let i = 0; i < plan.length; i++) {
        if (requestedVersion !== playbackVersion || abortController.signal.aborted) return;
        const step = plan[i];
        const outputPath = `/output/cloudplayer-${Date.now()}-${step.id}.mp4`;
        tempOutputs.push(outputPath);

        ffmpegCurrentStage = step.stage;
        ffmpegExecLog = [];
        ffmpegLogTail = [];

        showLoading(true, step.summary, {
          stage: step.stage,
          indeterminate: true,
          meta: i > 0 ? `Fallback step ${i + 1} of ${plan.length}` : '',
          actions: [{ label: 'Cancel', onClick: () => cancelCurrentPlaybackAction() }]
        });

        job.engineRunning = true;
        let stepArgs = step.buildArgs(inputPath, outputPath);
        let exitCode = await engine.exec(stepArgs);
        job.engineRunning = false;

        if (requestedVersion !== playbackVersion || abortController.signal.aborted) return;

        // Some MKV/TS files with AAC need the ADTS-to-ASC bitstream filter when remuxing into MP4.
        if (
          exitCode !== 0 &&
          (step.id === 'remux' || step.id === 'remux-audio' || step.id === 'remux-probe') &&
          /aac_adtstoasc/i.test(ffmpegExecLog.join('\n'))
        ) {
          ffmpegExecLog = [];
          ffmpegLogTail = [];
          stepArgs = stepArgs.slice(0, -1).concat(['-bsf:a', 'aac_adtstoasc', outputPath]);
          job.engineRunning = true;
          exitCode = await engine.exec(stepArgs);
          job.engineRunning = false;
          if (requestedVersion !== playbackVersion || abortController.signal.aborted) return;
        }

        if (exitCode !== 0) {
          lastErrorDetail = ffmpegLogTail.slice(-4).join(' | ');
          console.warn(`CloudPlayer FFmpeg step "${step.id}" failed (exit ${exitCode}):`, lastErrorDetail);
          try { await engine.deleteFile(outputPath); } catch (_) { /* ignore */ }
          continue;
        }

        const output = await engine.readFile(outputPath);
        try { await engine.deleteFile(outputPath); } catch (_) { /* ignore */ }

        if (!output || !output.byteLength) {
          lastErrorDetail = `Step "${step.id}" produced an empty file.`;
          continue;
        }

        const outputBytes = output.buffer.slice(
          output.byteOffset,
          output.byteOffset + output.byteLength
        );
        const convertedBlob = new Blob([outputBytes], { type: 'video/mp4' });

        // Test playback BEFORE caching so unplayable remuxes are never saved.
        const ok = await tryPlayBlob(movie, convertedBlob, requestedVersion, step.stage.toLowerCase(), false);
        if (requestedVersion !== playbackVersion) return;

        if (ok) {
          played = true;
          if (step.id === 'remux' || step.id === 'remux-audio' || step.id === 'remux-probe') {
            toast('Played using fast remux (no re-encoding).');
          } else if (step.id === 'audio-only') {
            toast('Played by converting audio only (original video kept).');
          }
          // Cache in IndexedDB only AFTER playback metadata verified OK.
          saveConvertedVideoToCache(movie, convertedBlob, step.id).catch(error => {
            console.warn('CloudPlayer could not cache the converted video:', error);
          });
          break;
        } else {
          lastErrorDetail = `Output from "${step.id}" could not be decoded by this browser.`;
          video.pause();
          video.removeAttribute('src');
          if (activeConvertedUrl) {
            URL.revokeObjectURL(activeConvertedUrl);
            activeConvertedUrl = '';
          }
          usingConvertedPlayback = false;
        }
      }

      if (!played && requestedVersion === playbackVersion) {
        throw new Error(lastErrorDetail || 'None of the compatibility strategies produced a playable MP4.');
      }
    } catch (error) {
      if (isAbortError(error) || requestedVersion !== playbackVersion) return;
      usingConvertedPlayback = false;
      activePlaybackSource = 'native';
      const message = describeError(error);
      console.error('CloudPlayer compatibility conversion failed:', error, ffmpegLogTail);
      const isAuth = /session expired|HTTP 401/i.test(message);
      showPlaybackFailure(
        movie,
        isAuth ? 'Session expired' : 'Compatibility failed',
        isAuth ? message : `Could not play this file: ${message}`,
        { showReconnect: isAuth, showRetry: true }
      );
      toast(isAuth ? 'Google session expired. Reconnect to continue.' : `Compatibility failed: ${message}`);
    } finally {
      ffmpegCurrentStage = '';
      if (engine) {
        for (const outPath of tempOutputs) {
          try { await engine.deleteFile(outPath); } catch (_) { /* ignore */ }
        }
        if (mounted) {
          try { await engine.unmount('/input'); } catch (_) { /* ignore */ }
        } else if (inputPath) {
          try { await engine.deleteFile(inputPath); } catch (_) { /* ignore */ }
        }
      }
      if (activeConversion === job) {
        activeConversion = null;
      }
    }
  }

  /* ========================================================================
     Google Identity & Service Worker Setup
     ======================================================================== */
  async function ensureIdentity() {
    await loadExternalScript(
      'https://accounts.google.com/gsi/client',
      () => Boolean(window.google?.accounts?.oauth2),
      'data-cloudplayer-gis'
    );
  }

  async function setupServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      throw new Error('This browser does not support Service Workers. Use a current browser over HTTPS.');
    }

    const swURL = new URL('./sw.js', document.baseURI);
    const scopeURL = new URL('./', document.baseURI);

    serviceWorkerRegistration = await navigator.serviceWorker.register(swURL.href, {
      scope: scopeURL.pathname,
      updateViaCache: 'none'
    });

    await navigator.serviceWorker.ready;

    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3500);
        navigator.serviceWorker.addEventListener(
          'controllerchange',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });
    }

    if (!navigator.serviceWorker.controller) {
      throw new Error(
        'CloudPlayer streaming is not active yet. Refresh this page once, then sign in again.'
      );
    }

    await sendTokenToWorker();
  }

  async function sendTokenToWorker() {
    const worker =
      navigator.serviceWorker?.controller || serviceWorkerRegistration?.active;
    if (!worker || !token || tokenExpiry <= Date.now()) return false;

    // Fast path for older sw.js versions that do not acknowledge CP_SET_TOKEN.
    if (swSupportsAck === false) {
      try { worker.postMessage({ type: 'CP_SET_TOKEN', token, expiresAt: tokenExpiry }); } catch (_) { /* ignore */ }
      return false;
    }

    return new Promise(resolve => {
      try {
        const channel = new MessageChannel();
        const timer = setTimeout(() => {
          swSupportsAck = false;
          try { channel.port1.close(); } catch (_) { /* ignore */ }
          resolve(false);
        }, 300);
        channel.port1.onmessage = () => {
          swSupportsAck = true;
          clearTimeout(timer);
          try { channel.port1.close(); } catch (_) { /* ignore */ }
          resolve(true);
        };
        worker.postMessage(
          { type: 'CP_SET_TOKEN', token, expiresAt: tokenExpiry },
          [channel.port2]
        );
      } catch (_) {
        resolve(false);
      }
    });
  }

  function clearWorkerToken() {
    const worker =
      navigator.serviceWorker?.controller || serviceWorkerRegistration?.active;
    try {
      worker?.postMessage({ type: 'CP_CLEAR_TOKEN' });
    } catch (_) { /* ignore */ }
  }

  navigator.serviceWorker?.addEventListener('message', event => {
    const data = event.data || {};

    if (data.type === 'CP_GET_TOKEN') {
      const port = event.ports?.[0];
      if (port) {
        port.postMessage(
          token && tokenExpiry > Date.now() + 10000
            ? { accessToken: token, expiresAt: tokenExpiry }
            : null
        );
      }
   } else if (data.type === 'CP_STREAM_AUTH_REQUIRED') {
  recordStreamEvent(data);
  savePosition();
  pendingResumeOnReconnect = Boolean(currentMovie?.driveId);
  token = '';
  tokenExpiry = 0;
  driveConnected = false;
  sessionStorage.removeItem('cp_access_token');
  sessionStorage.removeItem('cp_token_expiry');
  clearWorkerToken();
  setDriveStatus('Google session expired. Reconnect / Refresh Session.', false);
  toast('Google session expired. Reconnect to continue playback.');
  if (currentMovie && (!data.fileId || currentMovie.driveId === data.fileId)) {
    cancelActiveConversion('Session expired.');
    showAuthExpiredDeferred(currentMovie);
  }
}
  } 
                                             
let lastAuthNotifyAt = 0;

function notifyAuthRequired(data) {
  const now = Date.now();
  if (now - lastAuthNotifyAt < 30000) return; // max once per 30s
  lastAuthNotifyAt = now;
  // ... existing CP_STREAM_AUTH_REQUIRED logic
}
                                            
    } else if (data.type === 'CP_STREAM_ERROR') {
      recordStreamEvent(data);
      if (currentMovie && (!data.fileId || currentMovie.driveId === data.fileId) && !usingConvertedPlayback) {
        showPlaybackFailure(
          currentMovie,
          data.status === 403 ? 'Access denied' : 'Stream error',
          data.message || 'Google Drive streaming error.',
          { showReconnect: false, showRetry: true }
        );
      }
      toast(data.message || 'Google Drive streaming error.');
    }
  });

  async function verifyAccount(accessToken) {
    const response = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store'
    });

    if (!response.ok) {
      throw new Error('Google could not verify the signed-in account. Please try again.');
    }

    const user = await response.json();
    const email = String(user.email || '').trim().toLowerCase();
    const allowed = (CONFIG.ALLOWED_EMAILS || []).map(value =>
      String(value).trim().toLowerCase()
    );

    if (!user.email_verified || !allowed.includes(email)) {
      try {
        google.accounts.oauth2.revoke(accessToken, () => {});
      } catch (_) { /* Best effort revoke. */ }

      clearSession();
      const shownEmail = user.email || 'unknown account';
      const reason = !user.email_verified
        ? `Google reports ${shownEmail} is not email-verified.`
        : `Signed-in email "${shownEmail}" is not in config.js ALLOWED_EMAILS.`;
      const blockedText = document.querySelector('#unauthorisedScreen p');
      if (blockedText) {
        blockedText.textContent = `${reason} Check ALLOWED_EMAILS in config.js (each email must be its own quoted item separated by a comma) or sign in with an approved Gmail address.`;
      }
      $('driveAccountStatus').textContent = `Unauthorised account: ${shownEmail}`;
      $('cloudStatus').textContent = '● Unauthorised account';
      $('unauthorisedScreen').hidden = false;
      throw new Error(
        `Unauthorised account (${shownEmail}). This Google email is not on the CloudPlayer allowlist.`
      );
    }

    return user.email;
  }

  function saveSession() {
    try {
      sessionStorage.setItem('cp_access_token', token);
      sessionStorage.setItem('cp_token_expiry', String(tokenExpiry));
      sessionStorage.setItem('cp_account_email', accountEmail);
    } catch (_) { /* In-memory session still works if storage is disabled. */ }
  }

  function clearSession() {
    token = '';
    tokenExpiry = 0;
    accountEmail = '';
    driveConnected = false;
    lastStreamEvents.clear();
    ['cp_access_token', 'cp_token_expiry', 'cp_account_email'].forEach(key =>
      sessionStorage.removeItem(key)
    );
    clearWorkerToken();
  }

  async function requestGoogleToken(promptValue = '') {
    await ensureIdentity();

    return new Promise((resolve, reject) => {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: CONFIG.CLIENT_ID,
        scope: DRIVE_SCOPE,
        include_granted_scopes: true,
        callback: response => {
          if (response.error || !response.access_token) {
            reject(
              new Error(
                response.error_description || response.error || 'Google sign-in was cancelled.'
              )
            );
            return;
          }
          resolve(response);
        },
        error_callback: error =>
          reject(new Error(error?.message || 'Google sign-in could not start.'))
      });

      tokenClient.requestAccessToken({ prompt: promptValue });
    });
  }

  async function signIn(promptValue = 'select_account') {
    if (!configReady()) {
      toast('Complete config.js before connecting Google Drive.');
      return false;
    }

    try {
      await setupServiceWorker();
      const response = await requestGoogleToken(promptValue);

      token = response.access_token;
      tokenExpiry = Date.now() + (Number(response.expires_in) || 3600) * 1000;
      const prevEmail = String(sessionStorage.getItem('cp_account_email') || localStorage.getItem('cp_last_email') || '').trim().toLowerCase();
      accountEmail = await verifyAccount(token);
      const nextEmail = String(accountEmail || '').trim().toLowerCase();
      if (prevEmail && nextEmail && prevEmail !== nextEmail) {
        // Different Google account signed in on this browser: reset to configured default folder
        // instead of inheriting the previous account's personal "root" / folder stack.
        folderId = CONFIG.MOVIES_FOLDER_ID || '';
        folderStack = folderId
          ? [{ id: folderId, name: folderId === 'root' ? 'My Drive' : 'Movies' }]
          : [];
        if (folderId) localStorage.setItem('cp_folder_id', folderId);
        else localStorage.removeItem('cp_folder_id');
        writeJSON('cp_folder_stack', folderStack);
      }
      if (nextEmail) localStorage.setItem('cp_last_email', nextEmail);
      driveConnected = true;
      enforceFolderForAccount();
      lastStreamEvents.clear();

      $('unauthorisedScreen').hidden = true;
      saveSession();
      await sendTokenToWorker();
      setDriveStatus(`Connected as ${accountEmail}`, true);
      $('reconnectBanner').classList.remove('show');
      $('playerReconnectBanner')?.classList.remove('show');
      toast(`Google Drive connected as ${accountEmail}.`);

      if (pendingResumeOnReconnect && currentMovie?.driveId) {
        pendingResumeOnReconnect = false;
        await reloadCurrentMovie();
      } else if (folderId) {
        await loadDriveFolder();
      } else {
        toast('Choose your Movies folder to load your library.');
      }

      return true;
    } catch (error) {
      if (describeError(error).includes('Unauthorised account')) {
        driveConnected = false;
        $('unauthorisedScreen').hidden = false;
        setDriveStatus('Unauthorised account. Access denied.', false);
      } else {
        setDriveStatus(describeError(error), false);
      }

      toast(describeError(error) || 'Google sign-in failed.');
      return false;
    }
  }

  function requireToken() {
    if (!token || tokenExpiry <= Date.now() + 10000) {
      token = '';
      tokenExpiry = 0;
      driveConnected = false;
      sessionStorage.removeItem('cp_access_token');
      sessionStorage.removeItem('cp_token_expiry');
      clearWorkerToken();
      setDriveStatus('Google session expired. Reconnect / Refresh Session.', false);
      throw new Error('Google session expired. Click Reconnect / Refresh Session.');
    }
  }

  async function driveApi(url) {
    requireToken();

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store'
    });

    if (response.status === 401) {
      token = '';
      tokenExpiry = 0;
      driveConnected = false;
      sessionStorage.removeItem('cp_access_token');
      sessionStorage.removeItem('cp_token_expiry');
      clearWorkerToken();
      setDriveStatus('Google session expired. Reconnect / Refresh Session.', false);
      throw new Error('Google session expired. Reconnect to continue.');
    }

    if (!response.ok) {
      let detail = '';
      try {
        const body = await response.json();
        detail = body.error?.message || body.error || '';
      } catch (_) { /* No JSON body. */ }

      throw new Error(
        detail ||
          `Google Drive API returned ${response.status}. Check folder access and API configuration.`
      );
    }

    return response.json();
  }

  function escapeDriveQuery(value) {
    return String(value || '')
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'");
  }

  async function listDriveChildren(parentId, sharedWithMe = false) {
    const allFiles = [];
    let pageToken = '';

    do {
      const params = new URLSearchParams({
        q: sharedWithMe
          ? 'sharedWithMe = true and trashed = false'
          : `'${escapeDriveQuery(parentId)}' in parents and trashed = false`,
        pageSize: '1000',
        orderBy: 'folder,name',
        fields:
          'nextPageToken,files(id,name,mimeType,modifiedTime,size,parents,driveId,shortcutDetails(targetId,targetMimeType))',
        spaces: 'drive',
        includeItemsFromAllDrives: 'true',
        supportsAllDrives: 'true'
      });

      if (pageToken) params.set('pageToken', pageToken);

      const result = await driveApi(
        `https://www.googleapis.com/drive/v3/files?${params.toString()}`
      );

      allFiles.push(...(result.files || []));
      pageToken = result.nextPageToken || '';
    } while (pageToken);

    return allFiles;
  }

  function isVideoFile(file) {
    return Boolean(file && VIDEO_EXTENSIONS.has(fileExtension(file.name)));
  }

  /* ========================================================================
     Built-in Google Drive Folder Browser
     ======================================================================== */
  function openFolderPicker() {
    requireToken();

    return new Promise(resolve => {
      let finished = false;
      let mode = 'myDrive';
      let stack = [{ id: 'root', name: 'My Drive' }];
      let visibleItems = [];
      let loadVersion = 0;
      let searchValue = '';

      const overlay = document.createElement('div');
      overlay.setAttribute('role', 'presentation');
      overlay.style.cssText =
        'position:fixed;inset:0;z-index:10000;display:grid;place-items:center;padding:18px;background:rgba(0,0,0,.72);backdrop-filter:blur(7px);';

      const panel = document.createElement('section');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      panel.setAttribute('aria-label', 'Choose a Google Drive movies folder');
      panel.style.cssText =
        'width:min(760px,96vw);max-height:min(780px,90vh);display:flex;flex-direction:column;overflow:hidden;background:#171d29;color:#eaf0fb;border:1px solid #344055;border-radius:18px;box-shadow:0 24px 90px rgba(0,0,0,.5);font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;';

      const header = document.createElement('div');
      header.style.cssText =
        'display:flex;align-items:center;justify-content:space-between;gap:16px;padding:18px 20px;border-bottom:1px solid #303b4f;';

      const headingWrap = document.createElement('div');
      const heading = document.createElement('strong');
      heading.textContent = 'Choose your CloudPlayer Movies folder';
      heading.style.cssText = 'display:block;font-size:18px;';

      const subheading = document.createElement('div');
      subheading.textContent = 'Browse your own Drive folders or items shared with you.';
      subheading.style.cssText = 'margin-top:4px;color:#aebbd0;font-size:12px;';
      headingWrap.append(heading, subheading);

      const closeButton = document.createElement('button');
      closeButton.type = 'button';
      closeButton.textContent = '×';
      closeButton.setAttribute('aria-label', 'Close folder browser');
      closeButton.style.cssText =
        'width:36px;height:36px;border:1px solid #46546b;border-radius:10px;background:#222c3c;color:#fff;font-size:24px;cursor:pointer;';

      header.append(headingWrap, closeButton);

      const toolbar = document.createElement('div');
      toolbar.style.cssText =
        'display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:12px 20px;border-bottom:1px solid #303b4f;';

      const myDriveTab = document.createElement('button');
      const sharedTab = document.createElement('button');
      const backButton = document.createElement('button');
      const useCurrentButton = document.createElement('button');
      const search = document.createElement('input');

      function styleToolbarButton(button, primary = false) {
        button.type = 'button';
        button.style.cssText = `padding:9px 12px;border:1px solid ${
          primary ? '#ffad59' : '#46546b'
        };border-radius:9px;background:${
          primary ? '#ffad59' : '#222c3c'
        };color:${primary ? '#17202d' : '#eef3fb'};font-weight:650;cursor:pointer;`;
      }

      myDriveTab.textContent = 'My Drive';
      sharedTab.textContent = 'Shared with me';
      backButton.textContent = '← Back';
      useCurrentButton.textContent = 'Use this folder';
      styleToolbarButton(myDriveTab);
      styleToolbarButton(sharedTab);
      styleToolbarButton(backButton);
      styleToolbarButton(useCurrentButton, true);

      search.type = 'search';
      search.placeholder = 'Filter folders and videos…';
      search.setAttribute('aria-label', 'Filter folders and videos');
      search.style.cssText =
        'flex:1;min-width:180px;padding:9px 11px;border:1px solid #46546b;border-radius:9px;background:#101722;color:#eef3fb;outline:none;';

      toolbar.append(myDriveTab, sharedTab, backButton, useCurrentButton, search);

      const breadcrumb = document.createElement('div');
      breadcrumb.style.cssText =
        'padding:10px 20px;color:#b9c5d8;font-size:12px;background:#131a25;border-bottom:1px solid #303b4f;';

      const list = document.createElement('div');
      list.setAttribute('aria-live', 'polite');
      list.style.cssText = 'min-height:180px;overflow:auto;padding:10px 14px;';

      const footer = document.createElement('div');
      footer.style.cssText =
        'display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 20px;border-top:1px solid #303b4f;color:#aebbd0;font-size:12px;';

      const footerNote = document.createElement('span');
      footerNote.textContent =
        'Videos are shown so you can choose their containing folder, even when they are stored directly in My Drive.';

      const cancelButton = document.createElement('button');
      cancelButton.type = 'button';
      cancelButton.textContent = 'Cancel';
      cancelButton.style.cssText =
        'padding:9px 14px;border:1px solid #46546b;border-radius:9px;background:#222c3c;color:#eef3fb;cursor:pointer;';

      footer.append(footerNote, cancelButton);
      panel.append(header, toolbar, breadcrumb, list, footer);
      overlay.append(panel);
      document.body.appendChild(overlay);

      function finish(value) {
        if (finished) return;
        finished = true;
        document.removeEventListener('keydown', onKeyDown);
        overlay.remove();
        resolve(value);
      }

      function onKeyDown(event) {
        if (event.key === 'Escape') finish(null);
      }

      function makeMessage(message, isError = false) {
        list.replaceChildren();
        const node = document.createElement('div');
        node.textContent = message;
        node.style.cssText = `padding:28px 12px;text-align:center;color:${
          isError ? '#ff9d9d' : '#aebbd0'
        };`;
        list.append(node);
      }

      function makeAction(label, onClick, primary = false) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.style.cssText = `flex:0 0 auto;padding:8px 11px;border:1px solid ${
          primary ? '#ffad59' : '#46546b'
        };border-radius:8px;background:${
          primary ? '#ffad59' : '#222c3c'
        };color:${primary ? '#17202d' : '#eef3fb'};font-size:12px;font-weight:650;cursor:pointer;`;
        button.addEventListener('click', onClick);
        return button;
      }

      function renderRows(items) {
        list.replaceChildren();
        const query = searchValue.trim().toLowerCase();
        const filtered = items.filter(
          item => !query || String(item.name || '').toLowerCase().includes(query)
        );

        const folderItems = filtered.filter(
          item => item.mimeType === 'application/vnd.google-apps.folder'
        );
        const videoItems = filtered.filter(isVideoFile);

        if (!filtered.length) {
          makeMessage(
            query
              ? 'No folders or videos match this search.'
              : 'No folders or supported video files were found in this location.'
          );
          return;
        }

        filtered
          .filter(
            item =>
              item.mimeType === 'application/vnd.google-apps.folder' || isVideoFile(item)
          )
          .sort((a, b) => {
            const aFolder = a.mimeType === 'application/vnd.google-apps.folder';
            const bFolder = b.mimeType === 'application/vnd.google-apps.folder';
            return aFolder === bFolder
              ? String(a.name).localeCompare(String(b.name))
              : aFolder
                ? -1
                : 1;
          })
          .forEach(item => {
            const isFolder = item.mimeType === 'application/vnd.google-apps.folder';
            const row = document.createElement('div');
            row.style.cssText =
              'display:flex;align-items:center;gap:10px;padding:11px 9px;border-bottom:1px solid #293447;';

            const icon = document.createElement('span');
            icon.textContent = isFolder ? '📁' : '🎬';
            icon.style.cssText = 'width:26px;text-align:center;font-size:18px;';

            const info = document.createElement('div');
            info.style.cssText = 'min-width:0;flex:1;';

            const name = document.createElement('div');
            name.textContent = item.name || (isFolder ? 'Untitled folder' : 'Untitled video');
            name.style.cssText =
              'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:650;color:#f0f4fb;';

            const meta = document.createElement('div');
            const size = Number(item.size || 0);
            meta.textContent = isFolder
              ? 'Folder · Open to browse'
              : `Video file${size ? ` · ${formatBytes(size)}` : ''}`;
            meta.style.cssText = 'margin-top:2px;color:#99a8bd;font-size:11px;';

            info.append(name, meta);
            row.append(icon, info);

            if (isFolder) {
              row.append(
                makeAction('Open', () => {
                  stack.push({ id: item.id, name: item.name || 'Folder' });
                  loadItems();
                })
              );
              row.append(
                makeAction(
                  'Select',
                  () => finish({ id: item.id, name: item.name || 'Movies' }),
                  true
                )
              );
            } else {
              const parentId = Array.isArray(item.parents) ? item.parents[0] : '';
              row.append(
                makeAction(
                  parentId ? 'Use containing folder' : 'No parent folder',
                  async () => {
                    if (!parentId) return;
                    try {
                      const parent =
                        parentId === 'root'
                          ? {
                              id: 'root',
                              name: 'My Drive',
                              mimeType: 'application/vnd.google-apps.folder'
                            }
                          : await driveApi(
                              `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                                parentId
                              )}?fields=id,name,mimeType`
                            );

                      if (parent.mimeType !== 'application/vnd.google-apps.folder') {
                        throw new Error('The video parent is not an accessible folder.');
                      }

                      finish({ id: parent.id, name: parent.name || 'Movies' });
                    } catch (error) {
                      makeMessage(
                        describeError(error) || 'Could not open the video containing folder.',
                        true
                      );
                    }
                  },
                  true
                )
              );
            }

            list.append(row);
          });

        if (!folderItems.length && !videoItems.length) {
          makeMessage(
            'No folders or supported video files were found in this location.'
          );
        }
      }

      async function loadItems() {
        if (finished) return;
        const thisLoad = ++loadVersion;
        list.replaceChildren();
        makeMessage('Loading your Google Drive folders and videos…');

        const atSharedRoot = mode === 'shared' && stack.length === 0;
        const current = atSharedRoot ? null : stack[stack.length - 1];

        breadcrumb.textContent = atSharedRoot
          ? 'Shared with me'
          : `${mode === 'shared' ? 'Shared with me  /  ' : ''}${stack
              .map(item => item.name)
              .join('  /  ')}`;

        backButton.disabled =
          atSharedRoot ||
          (mode === 'myDrive' && stack.length <= 1) ||
          (mode === 'shared' && stack.length === 0);
        backButton.style.opacity = backButton.disabled ? '.45' : '1';

        useCurrentButton.disabled = atSharedRoot;
        useCurrentButton.style.opacity = atSharedRoot ? '.45' : '1';

        myDriveTab.style.background = mode === 'myDrive' ? '#31435b' : '#222c3c';
        sharedTab.style.background = mode === 'shared' ? '#31435b' : '#222c3c';

        try {
          const items = await listDriveChildren(
            atSharedRoot ? '' : current.id,
            atSharedRoot
          );
          if (finished || thisLoad !== loadVersion) return;
          visibleItems = items;
          renderRows(visibleItems);
        } catch (error) {
          if (!finished && thisLoad === loadVersion) {
            makeMessage(
              describeError(error) || 'Could not read this Google Drive location.',
              true
            );
          }
        }
      }

      myDriveTab.addEventListener('click', () => {
        mode = 'myDrive';
        stack = [{ id: 'root', name: 'My Drive' }];
        search.value = '';
        searchValue = '';
        loadItems();
      });

      sharedTab.addEventListener('click', () => {
        mode = 'shared';
        stack = [];
        search.value = '';
        searchValue = '';
        loadItems();
      });

      backButton.addEventListener('click', () => {
        if (mode === 'myDrive' && stack.length > 1) stack.pop();
        else if (mode === 'shared' && stack.length > 0) stack.pop();
        loadItems();
      });

      useCurrentButton.addEventListener('click', () => {
        if (mode === 'shared' && stack.length === 0) return;
        const current = stack[stack.length - 1];
        if (current) finish({ id: current.id, name: current.name || 'Movies' });
      });

      search.addEventListener('input', () => {
        searchValue = search.value;
        renderRows(visibleItems);
      });

      closeButton.addEventListener('click', () => finish(null));
      cancelButton.addEventListener('click', () => finish(null));
      overlay.addEventListener('click', event => {
        if (event.target === overlay) finish(null);
      });

      document.addEventListener('keydown', onKeyDown);
      loadItems();
      closeButton.focus();
    });
  }

  async function chooseFolder() {
    if (isViewerLocked()) {
      toast('This account can only access the main shared Movies folder.');
      return;
    }
    if (!driveConnected) {
      const ok = await signIn('select_account');
      if (!ok) return;
    }

    try {
      requireToken();
      const folder = await openFolderPicker();
      if (!folder) return;

      folderId = folder.id;
      folderStack = [{ id: folder.id, name: folder.name }];
      localStorage.setItem('cp_folder_id', folderId);
      writeJSON('cp_folder_stack', folderStack);
      $('selectedFolderLabel').textContent = `Movies folder: ${folder.name}`;

      await loadDriveFolder();
      setPage('movies');
      toast(`Selected folder: ${folder.name}`);
    } catch (error) {
      toast(describeError(error));
    }
  }

  function currentFolder() {
    return (
      folderStack[folderStack.length - 1] ||
      (folderId ? { id: folderId, name: 'Movies' } : null)
    );
  }

  async function listFolder(folder) {
    const allFiles = [];
    let pageToken = '';

    do {
      const params = new URLSearchParams({
        q: `'${escapeDriveQuery(extractFolderId(folder.id) || folder.id)}' in parents and trashed = false`,
        pageSize: '1000',
        orderBy: 'folder,name',
        fields:
          'nextPageToken,files(id,name,mimeType,modifiedTime,size,parents,driveId,capabilities(canDownload),shortcutDetails(targetId,targetMimeType))',
        spaces: 'drive',
        includeItemsFromAllDrives: 'true',
        supportsAllDrives: 'true'
      });

      if (pageToken) params.set('pageToken', pageToken);

      const result = await driveApi(
        `https://www.googleapis.com/drive/v3/files?${params.toString()}`
      );

      allFiles.push(...(result.files || []));
      pageToken = result.nextPageToken || '';
    } while (pageToken);

    return allFiles;
  }

  function renderFolderBrowser() {
    const current = currentFolder();
    const names = folderStack.map(item => item.name || 'Folder');
    const prefix = isViewerLocked() ? 'Shared Library' : 'Drive';

    $('folderCrumb').textContent = current
      ? `${prefix} / ${names.join(' / ')}`
      : 'Choose a Google Drive folder in Settings';

    $('selectedFolderLabel').textContent = current
      ? `Movies folder: ${names[0]}${names.length > 1 ? ` / ${names.slice(1).join(' / ')}` : ''}`
      : 'No Movies folder selected';

    $('folderUp').disabled = folderStack.length <= 1;

    const root = $('folderList');
    root.replaceChildren();

    childFolders.forEach(folder => {
      const button = document.createElement('button');
      button.className = 'folder-chip';
      button.type = 'button';
      button.textContent = `▣ ${folder.name}`;
      button.addEventListener('click', () => enterFolder(folder));
      root.appendChild(button);
    });

    $('folderHint').textContent = childFolders.length
      ? 'Open a subfolder to browse its videos.'
      : 'No subfolders in this location.';
  }

  async function enterFolder(folder) {
    folderStack.push({ id: folder.id, name: folder.name });
    writeJSON('cp_folder_stack', folderStack);
    await loadDriveFolder();
  }

  async function goUpFolder() {
    if (folderStack.length <= 1) return;
    folderStack.pop();
    writeJSON('cp_folder_stack', folderStack);
    await loadDriveFolder();
  }

  async function loadDriveFolder() {
    if (!driveConnected) return;
    requireToken();

    const folder = currentFolder();
    if (!folder) {
      $('folderCrumb').textContent = 'Choose a Google Drive folder in Settings';
      return;
    }

    if (folder.id !== 'root' && (!folder.name || folder.name === 'Movies')) {
      try {
        const metadata = await driveApi(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            folder.id
          )}?supportsAllDrives=true&fields=id,name,mimeType`
        );
        folder.name = metadata.name || folder.name || 'Movies';
        folderStack[folderStack.length - 1] = folder;
        writeJSON('cp_folder_stack', folderStack);
      } catch (_) { /* The list request below will provide the actionable error if access is missing. */ }
    }

    showLibrarySkeleton();
    $('cloudStatus').textContent = '● Loading Drive';

    try {
      const rawItems = await listFolder(folder);
      // Resolve Google Drive shortcuts pointing to shared folders or movie files
      const raw = rawItems.map(item =>
        item.mimeType === 'application/vnd.google-apps.shortcut' && item.shortcutDetails?.targetId
          ? {
              ...item,
              id: item.shortcutDetails.targetId,
              mimeType: item.shortcutDetails.targetMimeType || item.mimeType
            }
          : item
      );
      folderFiles = raw;

      childFolders = raw
        .filter(file => file.mimeType === 'application/vnd.google-apps.folder')
        .map(file => ({ id: file.id, name: file.name }))
        .sort((a, b) => a.name.localeCompare(b.name));

      const videos = raw.filter(isVideoFile);
      const subtitles = raw.filter(file =>
        SUBTITLE_EXTENSIONS.has(fileExtension(file.name))
      );
      const subtitleByName = new Map(
        subtitles.map(file => [baseName(file.name), file])
      );

      const driveMovies = videos.map(file => {
        const subtitle = subtitleByName.get(baseName(file.name));
        return {
          title: file.name.replace(/\.[^.]+$/, ''),
          name: file.name,
          driveId: file.id,
          url: buildStreamUrl(file.id, file.name, file.mimeType, false),
          subtitle: subtitle
            ? buildStreamUrl(subtitle.id, subtitle.name, subtitle.mimeType, true)
            : null,
          subtitleId: subtitle?.id || null,
          source: 'Google Drive',
          created: Date.parse(file.modifiedTime || '') || 0,
          modifiedTime: file.modifiedTime || '',
          size: Number(file.size) || 0,
          mimeType: file.mimeType || ''
        };
      });

      const manual = manualMovies.map(movie => ({
        ...movie,
        source: 'Manual',
        created: movie.created || 0
      }));

      const merged = new Map();
      [...driveMovies, ...manual].forEach(movie =>
        merged.set(movieKey(movie), movie)
      );

      movies = [...merged.values()];
      renderFolderBrowser();
      render();

      if (raw.length === 0) {
        console.warn('CloudPlayer: Drive folder returned 0 items for', {
          accountEmail,
          folderId: folder.id,
          isViewerLocked: isViewerLocked()
        });
        if (isViewerLocked()) {
          toast(`No files visible to ${accountEmail} in folder ${folder.name || folder.id}. Verify it is shared as Viewer with this Gmail.`);
        }
      }

      $('cloudStatus').textContent = `● ${videos.length} Drive movies`;
      setDriveStatus(
        `Connected as ${accountEmail} · ${videos.length} movie(s) found`,
        true
      );
    } catch (error) {
      console.error('Drive folder loading failed:', error);
      renderFolderBrowser();
      movies = manualMovies.map(movie => ({ ...movie, source: 'Manual' }));
      render();
      $('cloudStatus').textContent = '● Drive load failed';
      const hint = isViewerLocked()
        ? `Make sure the main Movies folder is shared as Viewer with ${accountEmail} in Google Drive.`
        : describeError(error) || 'Could not list this Drive folder.';
      if (isViewerLocked()) setDriveStatus(hint, false);
      toast(hint);
    }
  }

  function loadManualOnly() {
    movies = manualMovies.map(movie => ({
      ...movie,
      source: 'Manual',
      created: movie.created || 0
    }));
    render();
  }

  function signOut() {
    cancelActiveConversion('Signed out.');
    clearLoadedMetaHandler();
    destroyStreamPlayer();
    clearAudioTrackSelector();

    if (currentMovie?.driveId) {
      savePosition();
      video.pause();
      video.removeAttribute('src');
      video.load();
      currentMovie = null;
      $('videoEmpty').style.display = 'grid';
      $('playingTitle').textContent = 'No movie selected';
      $('playingMeta').textContent = 'Choose a movie from Home or Movies.';
      showLoading(false);
    }

    if (activeConvertedUrl) {
      URL.revokeObjectURL(activeConvertedUrl);
      activeConvertedUrl = '';
    }

    const oldToken = token;
    if (oldToken && window.google?.accounts?.oauth2?.revoke) {
      try {
        google.accounts.oauth2.revoke(oldToken, () => {});
      } catch (_) { /* Best effort. */ }
    }

    clearSession();
    applyRoleAccessUI();
    folderFiles = [];
    childFolders = [];
    loadManualOnly();
    setDriveStatus('Disconnected. Your Drive files remain unchanged.', false);
    $('reconnectBanner').classList.remove('show');
    $('playerReconnectBanner')?.classList.remove('show');
    toast('CloudPlayer disconnected from Google Drive.');
  }

  async function restoreSession() {
    const savedToken = sessionStorage.getItem('cp_access_token') || '';
    const expiry = Number(sessionStorage.getItem('cp_token_expiry') || 0);

    if (!savedToken || expiry <= Date.now() + 15000) {
      clearSession();
      loadManualOnly();
      setDriveStatus(
        'Not connected. Sign in with Google to load your Drive movies.',
        false
      );
      return;
    }

    try {
      await setupServiceWorker();
      token = savedToken;
      tokenExpiry = expiry;
      const prevEmail = String(sessionStorage.getItem('cp_account_email') || localStorage.getItem('cp_last_email') || '').trim().toLowerCase();
      accountEmail = await verifyAccount(token);
      const nextEmail = String(accountEmail || '').trim().toLowerCase();
      if (prevEmail && nextEmail && prevEmail !== nextEmail) {
        // Different Google account signed in on this browser: reset to configured default folder
        // instead of inheriting the previous account's personal "root" / folder stack.
        folderId = CONFIG.MOVIES_FOLDER_ID || '';
        folderStack = folderId
          ? [{ id: folderId, name: folderId === 'root' ? 'My Drive' : 'Movies' }]
          : [];
        if (folderId) localStorage.setItem('cp_folder_id', folderId);
        else localStorage.removeItem('cp_folder_id');
        writeJSON('cp_folder_stack', folderStack);
      }
      if (nextEmail) localStorage.setItem('cp_last_email', nextEmail);
      driveConnected = true;
      enforceFolderForAccount();
      await sendTokenToWorker();
      setDriveStatus(`Connected as ${accountEmail}`, true);

      if (folderId) await loadDriveFolder();
      else loadManualOnly();
    } catch (error) {
      clearSession();
      loadManualOnly();
      setDriveStatus(
        describeError(error) || 'Session expired. Reconnect Google Drive.',
        false
      );
    }
  }

  /* ========================================================================
     Aspect Ratio & Playback
     ======================================================================== */
  const ASPECT_MODES = {
    original: { ratio: null, fit: 'contain', label: 'Original' },
    '16:9': { ratio: '16 / 9', fit: 'cover', label: '16:9' },
    '21:9': { ratio: '21 / 9', fit: 'cover', label: '21:9 Cinema' },
    '4:3': { ratio: '4 / 3', fit: 'cover', label: '4:3' },
    stretch: { ratio: '16 / 9', fit: 'fill', label: 'Stretch' }
  };

  function applyAspectRatio(mode, notify = false) {
    const chosen = ASPECT_MODES[mode] ? mode : 'original';
    const settings = ASPECT_MODES[chosen];

    $('videoBox').style.aspectRatio =
      chosen === 'original' &&
      (usingStreamPlayer && activeStreamPlayer?.width && activeStreamPlayer?.height)
        ? `${activeStreamPlayer.width} / ${activeStreamPlayer.height}`
        : chosen === 'original' && video.videoWidth && video.videoHeight
          ? `${video.videoWidth} / ${video.videoHeight}`
          : settings.ratio || '16 / 9';

    video.style.objectFit = settings.fit;
    if (streamCanvas) streamCanvas.style.objectFit = settings.fit;
    $('aspectRatio').value = chosen;
    localStorage.setItem('cp_aspect_ratio', chosen);

    if (notify) {
      toast(
        chosen === 'original'
          ? 'Original movie aspect ratio'
          : chosen === 'stretch'
            ? 'Video stretched to fill the frame'
            : `${settings.label} framing applied`
      );
    }
  }

  /* ========================================================================
     Streaming Large-File Engine (Mediabunny + AC-3/E-AC-3) & Audio Languages
     ======================================================================== */
  function audioPrefKey(movie) {
    return `cp_audio_${encodeURIComponent(movieKey(movie))}`;
  }

  function getSavedAudioChoice(movie, tracks) {
    if (!Array.isArray(tracks) || !tracks.length) return -1;
    const savedRaw = localStorage.getItem(audioPrefKey(movie));
    if (savedRaw != null) {
      const idx = Number(savedRaw);
      if (Number.isInteger(idx) && idx >= 0 && idx < tracks.length) return idx;
    }
    const prefLang = String(localStorage.getItem('cp_pref_audio_lang') || '').trim().toLowerCase();
    if (prefLang) {
      const match = tracks.find(t => String(t.langCode || '').toLowerCase() === prefLang && t.canDecode !== false);
      if (match) return match.index;
    }
    const def = tracks.find(t => t.isDefault && t.canDecode !== false);
    if (def) return def.index;
    const firstDecodable = tracks.find(t => t.canDecode !== false);
    return firstDecodable ? firstDecodable.index : 0;
  }

  function updatePlayingMeta(extraLabel = '') {
    if (!currentMovie) return;
    const parts = [
      currentMovie.source || 'Movie',
      fileExtension(currentMovie.name || currentMovie.url).toUpperCase() || 'VIDEO'
    ];
    if (currentMovie.size) parts.push(formatBytes(currentMovie.size));
    if (extraLabel) parts.push(extraLabel);
    const activeTrack = detectedAudioTracks[selectedAudioTrackIndex];
    if (activeTrack && detectedAudioTracks.length > 1) {
      parts.push(activeTrack.langName || activeTrack.name || `Audio ${activeTrack.index + 1}`);
    }
    $('playingMeta').textContent = parts.join(' • ');
  }

  function renderAudioTrackSelector(tracks, activeIndex = 0) {
    const wrap = $('audioControl');
    const select = $('audioTrackSelect');
    if (!wrap || !select) return;

    detectedAudioTracks = Array.isArray(tracks) ? tracks : [];
    selectedAudioTrackIndex = Number.isInteger(activeIndex) ? activeIndex : 0;

    select.replaceChildren();
    if (!detectedAudioTracks.length) {
      wrap.hidden = true;
      return;
    }

    detectedAudioTracks.forEach((track, i) => {
      const opt = document.createElement('option');
      opt.value = String(i);
      const label = track.label || track.langName || track.name || `Track ${i + 1}`;
      opt.textContent = track.canDecode === false ? `${label} (unsupported)` : label;
      if (i === selectedAudioTrackIndex) opt.selected = true;
      select.appendChild(opt);
    });

    select.value = String(selectedAudioTrackIndex);
    select.disabled = detectedAudioTracks.length <= 1;
    wrap.hidden = false;
    updatePlayingMeta(usingStreamPlayer ? 'Direct Stream' : '');
  }

  function clearAudioTrackSelector() {
    detectedAudioTracks = [];
    selectedAudioTrackIndex = 0;
    const wrap = $('audioControl');
    const select = $('audioTrackSelect');
    if (select) select.replaceChildren();
    if (wrap) wrap.hidden = true;
  }

  async function loadStreamModule() {
    if (!streamModulePromise) {
      streamModulePromise = import('./stream-player.js?v=cp-stream-20270102e').catch(err => {
        streamModulePromise = null;
        throw err;
      });
    }
    return streamModulePromise;
  }

  function parseVttTime(str) {
    const clean = String(str || '').trim().replace(',', '.');
    const parts = clean.split(':').map(Number);
    if (parts.some(n => !Number.isFinite(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] || 0;
  }

  function parseVttCues(vttText) {
    const cues = [];
    const blocks = String(vttText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split(/\n{2,}/);
    for (const block of blocks) {
      const lines = block.trim().split('\n');
      const timeIdx = lines.findIndex(line => line.includes('-->'));
      if (timeIdx < 0) continue;
      const [startRaw, endRaw] = lines[timeIdx].split('-->');
      const start = parseVttTime(startRaw);
      const end = parseVttTime(String(endRaw || '').trim().split(/\s+/)[0]);
      const text = lines.slice(timeIdx + 1).join('\n').replace(/<[^>]+>/g, '').trim();
      if (text && end > start) cues.push({ start, end, text });
    }
    return cues;
  }

  async function loadSubtitleCuesForStream(movie) {
    streamSubtitleCues = [];
    if (!movie?.subtitle) return;
    try {
      const res = await fetch(movie.subtitle, { cache: 'no-store' });
      if (!res.ok) return;
      const text = await res.text();
      streamSubtitleCues = parseVttCues(text);
    } catch (_) { /* Optional subtitle overlay */ }
  }

  function updateStreamSubtitleOverlay(currentTime) {
    if (!streamSubEl) return;
    if (!usingStreamPlayer || !streamSubtitlesEnabled || !streamSubtitleCues.length) {
      streamSubEl.hidden = true;
      streamSubEl.textContent = '';
      return;
    }
    const cue = streamSubtitleCues.find(c => currentTime >= c.start && currentTime <= c.end);
    if (cue) {
      streamSubEl.textContent = cue.text;
      streamSubEl.hidden = false;
    } else {
      streamSubEl.hidden = true;
      streamSubEl.textContent = '';
    }
  }

  async function destroyStreamPlayer() {
    if (activeStreamPlayer) {
      const old = activeStreamPlayer;
      activeStreamPlayer = null;
      await old.destroy().catch(() => {});
    }
    usingStreamPlayer = false;
    if (streamCanvas) {
      streamCanvas.hidden = true;
    }
    if (streamSubEl) {
      streamSubEl.hidden = true;
      streamSubEl.textContent = '';
    }
    video.hidden = false;
  }

  async function inspectMovieAudioTracks(movie, requestedVersion) {
    if (!movie?.url) return;
    const inspectId = ++streamInspectVersion;
    const wrap = $('audioControl');
    const select = $('audioTrackSelect');
    if (wrap && select) {
      select.replaceChildren();
      const opt = document.createElement('option');
      opt.textContent = 'Checking audio…';
      select.appendChild(opt);
      select.disabled = true;
      wrap.hidden = false;
    }

    try {
      if (movie.driveId) {
        await sendTokenToWorker();
        if (inspectId !== streamInspectVersion || requestedVersion !== playbackVersion || currentMovie !== movie) return;
      }
      const mod = await loadStreamModule();
      if (inspectId !== streamInspectVersion || requestedVersion !== playbackVersion || currentMovie !== movie) return;
      const info = await mod.inspectMediaTracks(movie.url);
      if (inspectId !== streamInspectVersion || requestedVersion !== playbackVersion || currentMovie !== movie) return;
      if (info.audioTracks?.length) {
        console.info('CloudPlayer audio tracks detected:', info.audioTracks.map(t => t.label));
        const preferredIdx = getSavedAudioChoice(movie, info.audioTracks);
        renderAudioTrackSelector(info.audioTracks, preferredIdx >= 0 ? preferredIdx : 0);
      } else if (wrap && select) {
        wrap.hidden = true;
      }
    } catch (err) {
      // Fallback: check native browser audioTracks (e.g. Safari)
      if (video.audioTracks && video.audioTracks.length > 0 && currentMovie === movie) {
        const nativeTracks = [...video.audioTracks].map((t, i) => ({
          index: i,
          langCode: t.language || 'und',
          langName: t.language || '',
          name: t.label || '',
          label: t.label || t.language || `Track ${i + 1}`,
          canDecode: true,
          isDefault: Boolean(t.enabled)
        }));
        const enabledIdx = Math.max(0, nativeTracks.findIndex(t => t.isDefault));
        renderAudioTrackSelector(nativeTracks, enabledIdx);
      } else {
        console.warn('CloudPlayer: audio track inspection failed:', describeError(err));
        if (wrap) wrap.hidden = true;
      }
    }
  }

  async function startStreamPlayer(movie, requestedVersion, options = {}) {
    await destroyStreamPlayer();
    if (requestedVersion !== playbackVersion || currentMovie !== movie) return { ok: false, kind: 'cancelled' };

    if (!streamCanvas) {
      return { ok: false, kind: 'unsupported-env', message: 'Streaming canvas is not available.' };
    }

    showLoading(true, 'Starting large-file streaming engine (no size limit)…', {
      stage: 'Direct stream engine',
      indeterminate: true,
      actions: [{ label: 'Cancel', onClick: () => cancelCurrentPlaybackAction() }]
    });

    if (movie.driveId) {
      await sendTokenToWorker();
      if (requestedVersion !== playbackVersion || currentMovie !== movie) return { ok: false, kind: 'cancelled' };
    }

    let mod;
    try {
      mod = await loadStreamModule();
    } catch (err) {
      return { ok: false, kind: 'engine-load', message: describeError(err) };
    }
    if (requestedVersion !== playbackVersion || currentMovie !== movie) return { ok: false, kind: 'cancelled' };

    const startTime = Number.isFinite(options.startTime) ? options.startTime : getPosition(movie);
    const chosenTrack = Number.isInteger(options.audioTrackIndex)
      ? options.audioTrackIndex
      : getSavedAudioChoice(movie, detectedAudioTracks);

    video.pause();
    video.removeAttribute('src');
    video.hidden = true;
    streamCanvas.hidden = false;
    usingStreamPlayer = true;
    activePlaybackSource = 'stream';

    if (movie.subtitle) {
      streamSubtitlesEnabled = $('cc').classList.contains('selected') || true;
      loadSubtitleCuesForStream(movie);
      $('cc').classList.toggle('selected', streamSubtitlesEnabled);
    } else {
      streamSubtitleCues = [];
      streamSubtitlesEnabled = false;
      $('cc').classList.remove('selected');
    }

    const player = new mod.StreamPlayer(streamCanvas, {
      onReady: info => {
        if (activeStreamPlayer !== player || requestedVersion !== playbackVersion) return;
        if (info.duration > 0) $('duration').textContent = fmt(info.duration);
        applyAspectRatio($('aspectRatio').value, false);
        renderAudioTrackSelector(info.audioTracks || [], info.activeAudioIndex || 0);
        updatePlayingMeta('Direct Stream');
      },
      onTimeUpdate: time => {
        if (activeStreamPlayer !== player || requestedVersion !== playbackVersion) return;
        const dur = player.getDuration();
        if (dur > 0) {
          $('seek').value = String(Math.round((time / dur) * 1000));
          $('duration').textContent = fmt(dur);
        }
        $('currentTime').textContent = fmt(time);
        updateStreamSubtitleOverlay(time);
        savePosition();
      },
      onPlay: () => {
        if (activeStreamPlayer !== player) return;
        $('playPause').textContent = 'Ⅱ';
        showLoading(false);
      },
      onPause: () => {
        if (activeStreamPlayer !== player) return;
        $('playPause').textContent = '▶';
        savePosition(true);
      },
      onEnded: () => {
        if (activeStreamPlayer !== player) return;
        $('playPause').textContent = '▶';
        savePosition(true);
      },
      onBuffering: (isBuffering, label) => {
        if (activeStreamPlayer !== player || requestedVersion !== playbackVersion) return;
        if (isBuffering) {
          showLoading(true, label || 'Buffering stream…', {
            stage: 'Direct stream',
            indeterminate: true
          });
        } else {
          showLoading(false);
        }
      },
      onAutoplayBlocked: () => {
        showLoading(false);
        toast('Stream ready. Press Play to start video & audio.');
      },
      onError: err => {
        if (activeStreamPlayer !== player || requestedVersion !== playbackVersion) return;
        const msg = describeError(err);
        if (err?.kind === 'auth' || isAuthExpiredNow()) {
          pendingResumeOnReconnect = true;
          savePosition(true);
          showPlaybackFailure(
            movie,
            'Session expired',
            'Your Google Drive session expired during playback. Reconnect to resume where you left off.',
            { showReconnect: true, showRetry: false }
          );
          return;
        }
        showPlaybackFailure(movie, 'Stream error', msg, { showRetry: true });
        toast(msg);
      }
    });

    activeStreamPlayer = player;

    try {
      const started = await player.start(movie.url, {
        startTime: startTime >= 3 ? startTime : 0,
        audioTrackIndex: chosenTrack >= 0 ? chosenTrack : undefined,
        volume: Number($('volume').value),
        muted: video.muted,
        playbackRate: Number($('speed').value) || 1,
        autoPlay: true
      });
      if (requestedVersion !== playbackVersion || activeStreamPlayer !== player) {
        return { ok: false, kind: 'cancelled' };
      }
      if (startTime >= 5 && started?.duration && startTime < started.duration - 5) {
        toast(`Resumed at ${fmt(startTime)}`);
      }
      showLoading(false);
      return { ok: true };
    } catch (err) {
      if (activeStreamPlayer === player) {
        await destroyStreamPlayer();
      }
      if (requestedVersion !== playbackVersion) return { ok: false, kind: 'cancelled' };
      const kind = err?.kind || (/\b401\b/.test(describeError(err)) ? 'auth' : 'unsupported');
      return { ok: false, kind, message: describeError(err), audioTracks: err?.audioTracks || [] };
    }
  }

  async function handleAudioTrackChange(nextIndex) {
    if (!currentMovie || !Number.isInteger(nextIndex) || nextIndex < 0) return;
    const targetTrack = detectedAudioTracks[nextIndex];
    if (!targetTrack) return;

    selectedAudioTrackIndex = nextIndex;
    localStorage.setItem(audioPrefKey(currentMovie), String(nextIndex));
    if (targetTrack.langCode && targetTrack.langCode !== 'und') {
      localStorage.setItem('cp_pref_audio_lang', targetTrack.langCode);
    }

    // 1. Live instant switch when Streaming Engine is active
    if (usingStreamPlayer && activeStreamPlayer) {
      try {
        showLoading(true, `Switching audio to ${targetTrack.langName || targetTrack.label}…`, {
          stage: 'Audio language',
          indeterminate: true
        });
        await activeStreamPlayer.switchAudioTrack(nextIndex);
        showLoading(false);
        updatePlayingMeta('Direct Stream');
        toast(`Audio switched to ${targetTrack.langName || targetTrack.label}`);
      } catch (err) {
        showLoading(false);
        toast(describeError(err));
      }
      return;
    }

    // 2. Native HTML5 audioTracks switching (Safari / supported browsers)
    if (video.audioTracks && video.audioTracks.length > nextIndex) {
      for (let i = 0; i < video.audioTracks.length; i++) {
        video.audioTracks[i].enabled = i === nextIndex;
      }
      updatePlayingMeta('');
      toast(`Audio switched to ${targetTrack.langName || targetTrack.label}`);
      return;
    }

    // 3. Chrome / Edge / Firefox native <video> cannot switch tracks directly ->
    //    seamlessly hand off to the Range-based Streaming Engine at the exact timestamp!
    const currentPos = mediaCurrentTime();
    const thisPlayback = ++playbackVersion;
    if (activeConvertedUrl) {
      URL.revokeObjectURL(activeConvertedUrl);
      activeConvertedUrl = '';
    }
    usingConvertedPlayback = false;
    const res = await startStreamPlayer(currentMovie, thisPlayback, {
      startTime: currentPos,
      audioTrackIndex: nextIndex
    });
    if (res.ok) {
      toast(`Switched to ${targetTrack.langName || targetTrack.label} (Streaming Engine)`);
    } else if (res.kind !== 'cancelled') {
      showPlaybackFailure(
        currentMovie,
        'Audio switch failed',
        res.message || 'Could not switch audio language track in this browser.',
        { showRetry: true }
      );
      toast(res.message || 'Could not switch audio track.');
    }
  }

  async function playMovie(movie, { skipCache = false } = {}) {
    if (!movie?.url) return;

    cancelActiveConversion('Starting another video.');
    clearLoadedMetaHandler();
    await destroyStreamPlayer();
    clearAudioTrackSelector();
    streamInspectVersion += 1;

    playbackVersion += 1;
    const thisPlayback = playbackVersion;
    currentFallbackAttempted = false;
    usingConvertedPlayback = false;
    activePlaybackSource = 'native';

    if (activeConvertedUrl) {
      URL.revokeObjectURL(activeConvertedUrl);
      activeConvertedUrl = '';
    }

    if (movie.driveId && !driveConnected) {
      pendingResumeOnReconnect = true;
      setPage('settings');
      toast('Reconnect Google Drive before playing this movie.');
      $('reconnectBanner').classList.add('show');
      return;
    }

    if (movie.driveId) {
      lastStreamEvents.delete(movie.driveId);
    }

    savePosition();
    currentMovie = movie;
    remember(movie);
    setPage('player');

    $('videoEmpty').style.display = 'none';
    $('playingTitle').textContent = movie.title;
    $('playingMeta').textContent = `${movie.source || 'Movie'} • ${fileExtension(movie.name || movie.url).toUpperCase() || 'VIDEO'}${movie.size ? ` • ${formatBytes(movie.size)}` : ''}`;
    updateHeart();

    showLoading(true, 'Preparing playback…', { stage: 'Starting', indeterminate: true });
    video.pause();
    video.removeAttribute('src');
    video.querySelectorAll('track').forEach(track => track.remove());
    video.load();

    if (movie.subtitle) {
      const track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = 'English';
      track.srclang = 'en';
      track.src = movie.subtitle;
      video.appendChild(track);
      track.addEventListener('load', () => {
        track.track.mode = 'showing';
        $('cc').classList.add('selected');
      });
    } else {
      $('cc').classList.remove('selected');
    }

    // Fast metadata-only cache check (takes <1ms on a miss; never opens blob
    // store unless a previously converted copy actually exists).
    if (!skipCache) {
      const cached = await getCachedConvertedVideo(movie);
      if (thisPlayback !== playbackVersion || currentMovie !== movie) return;

      if (cached?.blob) {
        currentFallbackAttempted = true;
        showLoading(true, 'Opening saved compatible copy…', { stage: 'Cached playback', indeterminate: true });
        const ok = await tryPlayBlob(movie, cached.blob, thisPlayback, 'saved compatible copy', true);
        if (thisPlayback !== playbackVersion || currentMovie !== movie) return;
        if (ok) {
          render();
          return;
        }
        // Corrupt/unplayable cached copy: delete it and fall back to direct native stream.
        console.warn('CloudPlayer cached copy failed playback; removing corrupt cache entry.');
        await deleteCachedConvertedVideo(movie);
        usingConvertedPlayback = false;
        activePlaybackSource = 'native';
        currentFallbackAttempted = false;
        if (activeConvertedUrl) {
          URL.revokeObjectURL(activeConvertedUrl);
          activeConvertedUrl = '';
        }
      }
    }

    // Ensure Service Worker holds the current token before starting the first Range request.
    if (movie.driveId) {
      await sendTokenToWorker();
      if (thisPlayback !== playbackVersion || currentMovie !== movie) return;
    }

    showLoading(true, 'Streaming directly from Google Drive…', {
      stage: 'Direct stream',
      indeterminate: true
    });

    const onLoadedMeta = () => {
      if (thisPlayback !== playbackVersion || currentMovie !== movie) return;
      clearLoadedMetaHandler();

      applyAspectRatio($('aspectRatio').value, false);

      const saved = getPosition(movie);
      if (saved > 0 && Number.isFinite(video.duration) && saved < video.duration - 5) {
        video.currentTime = saved;
        toast(`Resumed at ${fmt(saved)}`);
      }

      $('duration').textContent = fmt(video.duration);
      showLoading(false);
    };
    activeLoadedMetaHandler = onLoadedMeta;
    video.addEventListener('loadedmetadata', onLoadedMeta, { once: true });

    // Setting video.src starts Range loading immediately (no redundant load()).
    video.src = movie.url;

    // In parallel (tiny Range header read only), detect all audio language tracks
    // so multi-audio movies show the Audio selector right in the player bar.
    inspectMovieAudioTracks(movie, thisPlayback);

    try {
      await video.play();
    } catch (_) {
      if (thisPlayback === playbackVersion && !video.error && !usingStreamPlayer) {
        showLoading(false);
        toast('Press Play to start this video.');
      }
    }

    render();
  }

  async function reloadCurrentMovie() {
    if (!currentMovie?.driveId) return;

    const saved =
      Number.isFinite(mediaCurrentTime()) && mediaCurrentTime() > 0
        ? mediaCurrentTime()
        : getPosition(currentMovie);

    const movie = currentMovie;
    const prevWasStream = usingStreamPlayer;
    const prevTrackIdx = selectedAudioTrackIndex;
    cancelActiveConversion('Reconnecting.');
    clearLoadedMetaHandler();
    await destroyStreamPlayer();

    playbackVersion += 1;
    const thisPlayback = playbackVersion;
    currentFallbackAttempted = false;
    usingConvertedPlayback = false;
    activePlaybackSource = 'native';
    lastStreamEvents.delete(movie.driveId);

    if (activeConvertedUrl) {
      URL.revokeObjectURL(activeConvertedUrl);
      activeConvertedUrl = '';
    }

    showLoading(true, 'Reconnecting to Google Drive…', { stage: 'Reconnecting', indeterminate: true });
    await sendTokenToWorker();
    if (thisPlayback !== playbackVersion || currentMovie !== movie) return;

    if (prevWasStream) {
      await startStreamPlayer(movie, thisPlayback, {
        startTime: saved,
        audioTrackIndex: prevTrackIdx
      });
      return;
    }

    const onLoadedMeta = async () => {
      if (thisPlayback !== playbackVersion || currentMovie !== movie) return;
      clearLoadedMetaHandler();
      if (saved > 0 && Number.isFinite(video.duration) && saved < video.duration - 2) {
        video.currentTime = saved;
      }
      showLoading(false);
      try {
        await video.play();
      } catch (_) {
        toast('Session refreshed. Press Play to resume.');
      }
    };
    activeLoadedMetaHandler = onLoadedMeta;
    video.addEventListener('loadedmetadata', onLoadedMeta, { once: true });

    video.pause();
    video.src = movie.url;
  }

  function updateHeart() {
    const active = currentMovie && isFavourite(currentMovie);
    $('favoriteBtn').classList.toggle('fav', Boolean(active));
    $('favoriteBtn').textContent = active ? '♥' : '♡';
    $('favoriteBtn').title = active
      ? 'Remove from favourites'
      : 'Add to favourites';
  }

  /* ========================================================================
     Player Controls & Events
     ======================================================================== */
  $('playPause').addEventListener('click', mediaTogglePlay);
  streamCanvas?.addEventListener('click', mediaTogglePlay);

  video.addEventListener('play', () => {
    if (!usingStreamPlayer) $('playPause').textContent = 'Ⅱ';
  });

  video.addEventListener('pause', () => {
    if (!usingStreamPlayer) $('playPause').textContent = '▶';
  });

  $('back10').addEventListener('click', () => mediaSkip(-10));

  $('forward10').addEventListener('click', () => mediaSkip(10));

  video.addEventListener('timeupdate', () => {
    if (usingStreamPlayer) return;
    if (video.duration) {
      $('seek').value = String(
        Math.round((video.currentTime / video.duration) * 1000)
      );
      $('currentTime').textContent = fmt(video.currentTime);
      $('duration').textContent = fmt(video.duration);
    }
    savePosition();
  });

  video.addEventListener('loadeddata', () => {
    if (!activeConversion && !usingStreamPlayer) showLoading(false);
  });
  video.addEventListener('waiting', () => {
    if (!activeConversion && !usingStreamPlayer) showLoading(true, 'Buffering…', { stage: 'Buffering', indeterminate: true });
  });
  video.addEventListener('playing', () => {
    if (!usingStreamPlayer) showLoading(false);
  });

  video.addEventListener('error', async () => {
    // Ignore errors fired while clearing src, switching movies, or while StreamPlayer is active
    if (!currentMovie || usingStreamPlayer || !video.getAttribute('src')) return;
    // tryPlayBlob handles its own errors during multi-tier conversion testing
    if (activeConversion) return;

    const thisPlayback = playbackVersion;
    const movie = currentMovie;

    if (isAuthExpiredNow()) {
      pendingResumeOnReconnect = true;
      setDriveStatus('Google session expired. Reconnect / Refresh Session.', false);
      $('reconnectBanner').classList.add('show');
      $('playerReconnectBanner')?.classList.add('show');
      showPlaybackFailure(
        movie,
        'Session expired',
        'Google session expired. Reconnect to continue playback.',
        { showReconnect: true, showRetry: false }
      );
      return;
    }

    const errorCode = video.error?.code || 0;

    // A previously cached copy failed during playback -> let user delete & retry
    if (activePlaybackSource === 'cache' && usingConvertedPlayback) {
      showPlaybackFailure(
        movie,
        'Cached copy error',
        'The saved compatible copy could not be decoded. Delete it and try again.',
        { showClearCache: true, showRetry: false }
      );
      return;
    }

    // Never start FFmpeg for network interruptions (MEDIA_ERR_NETWORK = 2)
    if (errorCode === 2) {
      showPlaybackFailure(
        movie,
        'Network error',
        'The stream was interrupted before playback could finish. Check your connection and retry.',
        { showRetry: true }
      );
      toast('Network error while streaming video.');
      return;
    }

    // For decode (3) or source-not-supported (4), verify via a 1-byte Range probe
    // that the real problem is a codec/container issue — NOT HTTP 401/403/404/SW/network!
    if ((errorCode === 3 || errorCode === 4) && !usingConvertedPlayback && !currentFallbackAttempted) {
      currentFallbackAttempted = true;
      showLoading(true, 'Checking stream before compatibility mode…', {
        stage: 'Diagnosing',
        indeterminate: true
      });

      const probe = await probeStreamBeforeConversion(movie, thisPlayback);
      if (thisPlayback !== playbackVersion || currentMovie !== movie) return;

      if (!probe.ok) {
        if (probe.kind === 'cancelled') return;
        if (probe.kind === 'auth') {
          pendingResumeOnReconnect = true;
          token = '';
          tokenExpiry = 0;
          driveConnected = false;
          sessionStorage.removeItem('cp_access_token');
          sessionStorage.removeItem('cp_token_expiry');
          clearWorkerToken();
          setDriveStatus('Google session expired. Reconnect / Refresh Session.', false);
          showPlaybackFailure(movie, 'Session expired', probe.message, {
            showReconnect: true,
            showRetry: false
          });
          return;
        }
        showPlaybackFailure(
          movie,
          probe.kind === 'sw' ? 'Streaming inactive' : 'Stream error',
          probe.message,
          { showRetry: true }
        );
        toast(probe.message);
        return;
      }

      // Confirmed real media bytes failed native decoding.
      // 1) Try Range-based Streaming Engine FIRST (unlimited file size: 3, 4, 5, 6+ GB,
      //    supports AC-3 / E-AC-3 audio and live multi-language switching!).
      const streamResult = await startStreamPlayer(movie, thisPlayback, {
        startTime: getPosition(movie)
      });
      if (thisPlayback !== playbackVersion || currentMovie !== movie) return;
      if (streamResult.ok) return;
      if (streamResult.kind === 'cancelled') return;
      if (streamResult.kind === 'auth') {
        pendingResumeOnReconnect = true;
        showPlaybackFailure(movie, 'Session expired', streamResult.message, {
          showReconnect: true,
          showRetry: false
        });
        return;
      }

      // 2) Only fall back to FFmpeg.wasm if the file fits under the 1.8 GB WASM cap.
      const knownBytes = Number(probe.size) || Number(movie.size) || 0;
      if (knownBytes > 0 && knownBytes <= MAX_CONVERSION_BYTES) {
        toast('Direct streaming could not decode this codec. Trying FFmpeg compatibility mode…');
        convertForBrowserPlayback(movie, thisPlayback, knownBytes);
        return;
      }
      let pendingAuthError = null;

function isMediaActivelyPlaying() {
  if (usingStreamPlayer && activeStreamPlayer) {
    return !activeStreamPlayer.isPaused() && !activeStreamPlayer.ended;
  }
  return !video.paused && !video.ended && video.readyState >= 2;
}

function showAuthExpiredDeferred(movie) {
  if (isMediaActivelyPlaying()) {
    pendingAuthError = { movie };
    toast('Google session expired — playback will continue from buffer. Reconnect before the buffer runs out.');
    return;
  }
  showPlaybackFailure(
    movie,
    'Session expired',
    'Your Google Drive session expired (HTTP 401). Reconnect to resume where you left off.',
    { showReconnect: true, showRetry: false }
  );
}

video.addEventListener('waiting', () => {
  if (pendingAuthError && currentMovie === pendingAuthError.movie) {
    showPlaybackFailure(
      currentMovie,
      'Session expired',
      'Your Google Drive session expired (HTTP 401). Reconnect to resume where you left off.',
      { showReconnect: true, showRetry: false }
    );
  }
});

video.addEventListener('playing', () => {
  if (pendingAuthError) {
    showLoading(false); // hide modal if it was shown
  }
});

      // 3) Large (>1.8 GB) file with codec unsupported even by the Streaming Engine (e.g. DTS / legacy Xvid).
      showPlaybackFailure(
        movie,
        'Unsupported codec',
        streamResult.message ||
          `This ${formatBytes(knownBytes)} file uses a codec that browsers cannot decode directly. Open it in Google Drive or VLC.`,
        { showRetry: true }
      );
      toast(streamResult.message || 'Unsupported codec for direct browser streaming.');
      return;
    }

    const details = video.error?.message ? ` (${video.error.message})` : '';
    const message = usingConvertedPlayback
      ? `The converted MP4 could not be decoded by this browser${details}.`
      : `Playback failed (media error ${errorCode}). Try another file or use a supported H.264/AAC video${details}.`;

    showPlaybackFailure(movie, 'Playback error', message, { showRetry: true });
    toast(message);
  });

  let streamSeekTimer = null;
  $('seek').addEventListener('input', () => {
    const dur = mediaDuration();
    if (!dur) return;
    const target = (Number($('seek').value) / 1000) * dur;
    if (usingStreamPlayer && activeStreamPlayer) {
      $('currentTime').textContent = fmt(target);
      clearTimeout(streamSeekTimer);
      streamSeekTimer = setTimeout(() => mediaSeekTo(target), 160);
      return;
    }
    mediaSeekTo(target);
  });
  $('seek').addEventListener('change', () => {
    if (!usingStreamPlayer || !activeStreamPlayer) return;
    const dur = mediaDuration();
    if (!dur) return;
    clearTimeout(streamSeekTimer);
    mediaSeekTo((Number($('seek').value) / 1000) * dur);
  });

  $('volume').addEventListener('input', () => {
    video.volume = Number($('volume').value);
    video.muted = video.volume === 0;
    if (activeStreamPlayer) {
      activeStreamPlayer.setVolume(video.volume);
      activeStreamPlayer.setMuted(video.muted);
    }
    updateMute();
  });

  $('mute').addEventListener('click', () => {
    video.muted = !video.muted;
    if (activeStreamPlayer) activeStreamPlayer.setMuted(video.muted);
    updateMute();
  });

  function updateMute() {
    $('mute').textContent = video.muted || video.volume === 0 ? '🔇' : '🔊';
  }

  $('speed').addEventListener('change', () => {
    const rate = Number($('speed').value);
    video.playbackRate = rate;
    if (activeStreamPlayer) activeStreamPlayer.setPlaybackRate(rate).catch(() => {});
    toast(`Playback speed ${$('speed').value}x`);
  });

  $('audioTrackSelect')?.addEventListener('change', () => {
    const idx = Number($('audioTrackSelect').value);
    handleAudioTrackChange(idx);
  });

  $('aspectRatio').addEventListener('change', () =>
    applyAspectRatio($('aspectRatio').value, true)
  );

  applyAspectRatio(localStorage.getItem('cp_aspect_ratio') || 'original');

  $('cc').addEventListener('click', () => {
    if (usingStreamPlayer) {
      if (!currentMovie?.subtitle) return toast('No subtitle file supplied for this movie.');
      streamSubtitlesEnabled = !streamSubtitlesEnabled;
      $('cc').classList.toggle('selected', streamSubtitlesEnabled);
      updateStreamSubtitleOverlay(mediaCurrentTime());
      return;
    }
    const tracks = [...video.textTracks];
    if (!tracks.length) return toast('No subtitle file supplied for this movie.');

    const showing = tracks.some(track => track.mode === 'showing');
    tracks.forEach(track => {
      track.mode = showing ? 'disabled' : 'showing';
    });
    $('cc').classList.toggle('selected', !showing);
  });

  $('fullscreen').addEventListener('click', () => {
    const box = $('videoBox');
    if (document.fullscreenElement) document.exitFullscreen?.();
    else if (box.requestFullscreen) box.requestFullscreen();
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
  });

  $('cast').addEventListener('click', async () => {
    if (video.remote?.prompt) {
      try {
        await video.remote.prompt();
        toast('Opening available playback devices…');
      } catch (error) {
        toast(
          error.name === 'NotFoundError'
            ? 'No compatible cast device found.'
            : 'Casting could not start in this browser.'
        );
      }
    } else if (video.webkitShowPlaybackTargetPicker) {
      video.webkitShowPlaybackTargetPicker();
    } else {
      toast('Remote playback is not supported by this browser.');
    }
  });

  $('favoriteBtn').addEventListener('click', () =>
    toggleFavourite(currentMovie)
  );

  $('backToMovies').addEventListener('click', () => setPage('movies'));

  /* ========================================================================
     Navigation, Search, Folder Browsing & Settings Controls
     ======================================================================== */
  $('nav').addEventListener('click', event => {
    const button = event.target.closest('button[data-page]');
    if (button) setPage(button.dataset.page);
  });

  document.querySelectorAll('[data-goto]').forEach(button =>
    button.addEventListener('click', () => setPage(button.dataset.goto))
  );

  $('heroPlay').addEventListener('click', () => setPage('movies'));
  $('movieSearch').addEventListener('input', renderAll);
  $('sortMovies').addEventListener('change', renderAll);

  $('menuBtn').addEventListener('click', () => {
    $('sidebar').classList.toggle('open');
    $('backdrop').classList.toggle('show');
  });

  $('backdrop').addEventListener('click', () => {
    $('sidebar').classList.remove('open');
    $('backdrop').classList.remove('show');
  });

  $('refreshBtn').addEventListener('click', () =>
    driveConnected
      ? loadDriveFolder().catch(error => toast(describeError(error)))
      : signIn('select_account')
  );

  $('connectDrive').addEventListener('click', () => signIn('select_account'));
  $('switchGoogleAccount').addEventListener('click', () =>
    signIn('select_account')
  );
  $('reconnectDrive').addEventListener('click', () => signIn(''));
  $('playerReconnectDrive')?.addEventListener('click', () => signIn(''));
  $('selectFolder').addEventListener('click', chooseFolder);

  $('refreshDrive').addEventListener('click', () =>
    driveConnected
      ? loadDriveFolder().catch(error => toast(describeError(error)))
      : signIn('')
  );

  $('disconnectDrive').addEventListener('click', signOut);
  $('folderUp').addEventListener('click', () =>
    goUpFolder().catch(error => toast(describeError(error)))
  );

  $('clearCompatCache')?.addEventListener('click', async () => {
    try {
      await clearAllConvertedCache();
      toast('Local compatibility cache cleared.');
    } catch (error) {
      toast(`Could not clear cache: ${describeError(error)}`);
    }
  });

  $('searchExpand').addEventListener('click', () => {
    const wrap = $('topSearchWrap');
    const opening = !wrap.classList.contains('expanded');
    wrap.classList.toggle('expanded', opening);
    $('searchExpand').classList.toggle('selected', opening);

    if (opening) setTimeout(() => $('globalSearch').focus(), 180);
    else $('globalSearch').value = '';
  });

  $('globalSearch').addEventListener('input', () => {
    $('movieSearch').value = $('globalSearch').value;
    renderAll();
    if (
      $('globalSearch').value.trim() &&
      !$('page-movies').classList.contains('active')
    ) {
      setPage('movies');
    }
  });

  $('addManual').addEventListener('click', () => {
    const title = $('manualTitle').value.trim();
    const url = $('manualUrl').value.trim();
    const subtitle = $('manualVtt').value.trim();

    if (!title || !/^https?:\/\//i.test(url)) {
      return toast('Enter a title and valid direct video URL.');
    }

    let linkExtension = '';
    try {
      linkExtension = fileExtension(new URL(url).pathname);
    } catch (_) { /* handled below */ }

    if (!VIDEO_EXTENSIONS.has(linkExtension)) {
      return toast('Supported formats only: MP4, MKV, MOV, WebM, AVI and M4V.');
    }

    manualMovies.push({
      id: `manual-${
        window.crypto?.randomUUID ? window.crypto.randomUUID() : Date.now()
      }`,
      title,
      url,
      subtitle: subtitle || null,
      created: Date.now(),
      source: 'Manual'
    });

    writeJSON('cp_manual', manualMovies);
    $('manualTitle').value = $('manualUrl').value = $('manualVtt').value = '';

    if (driveConnected && currentFolder()) loadDriveFolder();
    else loadManualOnly();

    toast('Movie added.');
  });

  function renderManual() {
    const root = $('manualList');
    root.replaceChildren();

    manualMovies.forEach((movie, index) => {
      const row = document.createElement('div');
      row.style.cssText =
        'display:flex;justify-content:space-between;gap:10px;align-items:center;padding:9px 0;border-top:1px solid #383838;font-size:12px';

      const title = document.createElement('span');
      title.textContent = movie.title;

      const remove = document.createElement('button');
      remove.className = 'cbtn';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => {
        manualMovies.splice(index, 1);
        writeJSON('cp_manual', manualMovies);
        if (driveConnected && currentFolder()) loadDriveFolder();
        else loadManualOnly();
      });

      row.append(title, remove);
      root.appendChild(row);
    });
  }

  // Clear playback data only after a deliberate press-and-hold.
  const clearButton = $('clearHistory');
  let holdTimer = null;
  let holdComplete = false;

  clearButton.addEventListener('pointerdown', () => {
    holdComplete = false;
    clearButton.classList.add('holding');

    holdTimer = setTimeout(() => {
      holdComplete = true;
      clearButton.classList.remove('holding');
      clearButton.classList.add('progressing');

      Object.keys(localStorage)
        .filter(key => key.startsWith('cp_pos_') || key === 'cp_history')
        .forEach(key => localStorage.removeItem(key));

      render();
      toast('Playback positions and history cleared.');
      setTimeout(() => clearButton.classList.remove('progressing'), 650);
    }, 1600);
  });

  ['pointerup', 'pointerleave', 'pointercancel'].forEach(type =>
    clearButton.addEventListener(type, () => {
      clearTimeout(holdTimer);
      clearButton.classList.remove('holding');
    })
  );

  clearButton.addEventListener('click', event => {
    event.preventDefault();
    if (!holdComplete) {
      toast('Press and hold for 1.6 seconds to confirm.');
    }
  });

  // Original interface motion effects: animated navigation pill, magnetic buttons and card tilt.
  const navRoot = $('nav');
  const navPill = document.createElement('span');
  navPill.className = 'nav-pill';
  navRoot.prepend(navPill);

  function moveNavPill() {
    const active = navRoot.querySelector('button.active');
    if (active) {
      navPill.style.transform = `translateY(${active.offsetTop}px)`;
      navPill.style.height = `${active.offsetHeight}px`;
    }
  }

  window.addEventListener('resize', moveNavPill);

  function showLibrarySkeleton() {
    [
      'homeContinue',
      'homeRecent',
      'homeMovies',
      'allMovies',
      'continueGrid',
      'recentGrid'
    ].forEach(id => {
      const root = $(id);
      if (!root) return;
      root.replaceChildren();

      for (let index = 0; index < 4; index++) {
        const card = document.createElement('article');
        card.className = 'movie-card skeleton-card';
        card.innerHTML = '<div class="poster"></div><h3>Loading title</h3><p>Loading</p>';
        root.appendChild(card);
      }
    });
  }

  function attachTilt() {
    if (document.body.classList.contains('motion-off')) return;

    document.querySelectorAll('.movie-card:not(.skeleton-card)').forEach(card => {
      if (card.dataset.tiltBound) return;
      card.dataset.tiltBound = '1';

      card.addEventListener('pointermove', event => {
        if (document.body.classList.contains('motion-off')) return;
        const rect = card.getBoundingClientRect();
        const x = (event.clientY - rect.top) / rect.height - 0.5;
        const y = (event.clientX - rect.left) / rect.width - 0.5;
        card.style.transform = `perspective(650px) rotateX(${-x * 5}deg) rotateY(${
          y * 5
        }deg) translateY(-2px)`;
      });

      card.addEventListener('pointerleave', () => {
        card.style.transform = '';
      });
    });
  }

  function addButtonMotion(button) {
    button.addEventListener('pointermove', event => {
      if (document.body.classList.contains('motion-off')) return;
      const rect = button.getBoundingClientRect();
      button.style.transform = `translate(${
        (event.clientX - rect.left - rect.width / 2) * 0.08
      }px, ${(event.clientY - rect.top - rect.height / 2) * 0.1}px)`;
    });

    button.addEventListener('pointerleave', () => {
      button.style.transform = '';
    });

    button.addEventListener('click', () => {
      if (document.body.classList.contains('motion-off')) return;
      button.classList.remove('progressing');
      void button.offsetWidth;
      button.classList.add('progressing');
      setTimeout(() => button.classList.remove('progressing'), 650);
    });
  }

  document.querySelectorAll('.primary').forEach(addButtonMotion);

  const motionToggle = $('motionToggle');
  motionToggle.checked = localStorage.getItem('cp_motion') !== 'off';

  function applyMotion() {
    document.body.classList.toggle('motion-off', !motionToggle.checked);
    localStorage.setItem('cp_motion', motionToggle.checked ? 'on' : 'off');
  }

  motionToggle.addEventListener('change', applyMotion);
  applyMotion();

  document.addEventListener('keydown', event => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      return;
    }

    if (event.code === 'Space' && currentMovie) {
      event.preventDefault();
      mediaTogglePlay();
    }

    if (event.key === 'ArrowLeft' && currentMovie) {
      mediaSkip(-10);
    }

    if (event.key === 'ArrowRight' && currentMovie && mediaDuration() > 0) {
      mediaSkip(10);
    }

    if (event.key.toLowerCase() === 'f' && currentMovie) $('fullscreen').click();
    if (event.key.toLowerCase() === 'm' && currentMovie) $('mute').click();
  });

  window.addEventListener('beforeunload', () => {
    savePosition(true);
    cancelActiveConversion('Page closing.');
    destroyStreamPlayer();
    if (activeConvertedUrl) URL.revokeObjectURL(activeConvertedUrl);
    ffmpegResourceUrls.forEach(url => URL.revokeObjectURL(url));
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') savePosition(true);
  });
  /* ═══════════════════════════════════════════════════════════════════
   PLAYER OVERLAY CONTROLLER
   Purely additive — does not interfere with app.js listeners.
   ═══════════════════════════════════════════════════════════════════ */
(function () {
  const box     = document.getElementById('videoBox');
  const overlay = document.getElementById('playerOverlay');
  const video   = document.getElementById('video');
  if (!box || !overlay || !video) return;

  /* ── 1. Auto-hide overlay ──────────────────────────────────────── */
  let hideTimer = null;
  function showOverlay() {
    box.classList.add('ov-active');
    clearTimeout(hideTimer);
    if (!video.paused) {
      hideTimer = setTimeout(() => box.classList.remove('ov-active'), 3000);
    }
  }
  function hideOverlay() {
    clearTimeout(hideTimer);
    box.classList.remove('ov-active');
  }
  ['mousemove', 'mousedown', 'touchstart', 'keydown'].forEach(ev =>
    box.addEventListener(ev, showOverlay, { passive: true })
  );
  video.addEventListener('play',  showOverlay);
  video.addEventListener('pause', () => { clearTimeout(hideTimer); box.classList.add('ov-active'); });
  box.addEventListener('mouseleave', () => { if (!video.paused) hideOverlay(); });

  /* ── 2. Play/Pause icon sync ───────────────────────────────────── */
  const playIcon = document.getElementById('ovPlayIcon');
  const playBtn  = document.getElementById('playPause');
  function syncPlayIcon() {
    if (!playIcon) return;
    playIcon.innerHTML = video.paused
      ? '<path d="M8 5v14l11-7z"/>'
      : '<path d="M7 5h4v14H7zM13 5h4v14h-4z"/>';
    playBtn && playBtn.classList.toggle('playing', !video.paused);
  }
  video.addEventListener('play',  syncPlayIcon);
  video.addEventListener('pause', syncPlayIcon);
  document.addEventListener('DOMContentLoaded', syncPlayIcon);

  /* ── 3. Seek fill sync ─────────────────────────────────────────── */
  const seekFill = document.getElementById('ovSeekFill');
  const seek     = document.getElementById('seek');
  function syncSeekFill() {
    if (!seekFill || !seek) return;
    seekFill.style.width = (seek.value / seek.max * 100) + '%';
  }
  seek && seek.addEventListener('input', syncSeekFill);
  video.addEventListener('timeupdate', () => {
    if (seek && video.duration) {
      seek.value = Math.round((video.currentTime / video.duration) * 1000);
      syncSeekFill();
    }
  });

  /* ── 4. Language panel ─────────────────────────────────────────── */
  const langBtn   = document.getElementById('ovLanguage');
  const langPanel = document.getElementById('ovLangPanel');
  const langList  = document.getElementById('ovLangList');
  const langBadge = document.getElementById('ovLangBadge');
  const nativeSel = document.getElementById('audioTrackSelect'); // app.js target

  function closePanels() {
    document.querySelectorAll('.ov-panel').forEach(p => p.hidden = true);
    document.querySelectorAll('.ov-round, .ov-icon').forEach(b => b.classList.remove('active'));
  }
  function togglePanel(panel, btn) {
    const wasOpen = !panel.hidden;
    closePanels();
    if (!wasOpen) { panel.hidden = false; btn && btn.classList.add('active'); }
  }

  langBtn && langBtn.addEventListener('click', e => {
    e.stopPropagation();
    togglePanel(langPanel, langBtn);
    if (!langPanel.hidden) refreshLanguages();
  });
  document.getElementById('ovLangClose')?.addEventListener('click', closePanels);

  /* Build the language list from any available source:
       1) native video.audioTracks (Safari / some Chrome)
       2) the existing #audioTrackSelect options (app.js)
       3) fallback single "Original" */
  function collectTracks() {
    const out = [];
    // Native AudioTrackList
    if (video.audioTracks && video.audioTracks.length) {
      for (let i = 0; i < video.audioTracks.length; i++) {
        const t = video.audioTracks[i];
        out.push({
          id: i,
          label: t.label || t.language || ('Track ' + (i + 1)),
          code: (t.language || '').slice(0, 2).toUpperCase() || '—',
          enabled: t.enabled
        });
      }
    }
    // Fallback / merge with native <select> populated by app.js
    if (!out.length && nativeSel && nativeSel.options.length) {
      Array.from(nativeSel.options).forEach((opt, i) => {
        out.push({
          id: i,
          label: opt.textContent.trim() || ('Track ' + (i + 1)),
          code: (opt.value || '').slice(0, 2).toUpperCase() || '—',
          enabled: i === 0
        });
      });
    }
    return out;
  }

  function refreshLanguages() {
    if (!langList) return;
    const tracks = collectTracks();
    langList.innerHTML = '';
    if (!tracks.length) {
      langList.innerHTML = '<div class="ov-lang-empty">This video exposes a single audio track. Multi-language files will list every language here automatically.</div>';
      return;
    }
    tracks.forEach(t => {
      const btn = document.createElement('button');
      btn.className = 'ov-lang-item' + (t.enabled ? ' selected' : '');
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', t.enabled ? 'true' : 'false');
      btn.innerHTML = `<span>${t.label}</span><span class="lang-code">${t.code}</span>`;
      btn.addEventListener('click', () => selectLanguage(t.id));
      langList.appendChild(btn);
    });
    // Update badge with the active track's 2-letter code
    const active = tracks.find(t => t.enabled) || tracks[0];
    if (active && langBadge) langBadge.textContent = active.code;
  }

  function selectLanguage(id) {
    // 1) Native AudioTrack
    if (video.audioTracks && video.audioTracks.length > id) {
      for (let i = 0; i < video.audioTracks.length; i++) {
        video.audioTracks[i].enabled = (i === id);
      }
    }
    // 2) Sync the hidden native select that app.js may be listening to
    if (nativeSel && nativeSel.options.length > id) {
      nativeSel.selectedIndex = id;
      nativeSel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    refreshLanguages();
    // Reflect on the button badge immediately
    const tracks = collectTracks();
    const active = tracks[id];
    if (active && langBadge) langBadge.textContent = active.code;
  }

  // Keep the badge synced if app.js updates the native select directly
  nativeSel && nativeSel.addEventListener('change', () => {
    refreshLanguages();
  });

  /* ── 5. Settings panel ─────────────────────────────────────────── */
  const settingsBtn   = document.getElementById('ovSettings');
  const settingsPanel = document.getElementById('ovSettingsPanel');
  settingsBtn && settingsBtn.addEventListener('click', e => {
    e.stopPropagation();
    togglePanel(settingsPanel, settingsBtn);
  });
  document.getElementById('ovSettingsClose')?.addEventListener('click', closePanels);

  /* ── 6. Back / Exit ────────────────────────────────────────────── */
  document.getElementById('ovBack')?.addEventListener('click', () => {
    document.getElementById('backToMovies')?.click();
  });
  document.getElementById('ovExit')?.addEventListener('click', () => {
    document.getElementById('backToMovies')?.click();
  });

  /* ── 7. Rewind button (left rail) ──────────────────────────────── */
  document.getElementById('ovRewind')?.addEventListener('click', () => {
    document.getElementById('back10')?.click();
  });

  /* ── 8. CC / Volume shortcuts in top bar ──────────────────────── */
  document.getElementById('ovCC')?.addEventListener('click', () => document.getElementById('cc')?.click());
  document.getElementById('ovVolume')?.addEventListener('click', () => {
    settingsPanel.hidden = false;
    settingsBtn?.classList.add('active');
    langPanel.hidden = true;
  });
  document.getElementById('ovAutoplay')?.addEventListener('click', () => {
    settingsPanel.hidden = false;
    settingsBtn?.classList.add('active');
    langPanel.hidden = true;
  });

  /* ── 9. Lock ───────────────────────────────────────────────────── */
  document.getElementById('ovLock')?.addEventListener('click', () => {
    box.classList.toggle('ov-locked');
    showOverlay();
  });

  /* ── 10. Brightness ────────────────────────────────────────────── */
  const brightRange = document.getElementById('ovBrightnessRange');
  brightRange && brightRange.addEventListener('input', () => {
    video.style.filter = `brightness(${brightRange.value})`;
    const c = document.getElementById('streamCanvas');
    if (c) c.style.filter = `brightness(${brightRange.value})`;
  });
  document.getElementById('ovBrightness')?.addEventListener('click', e => {
    e.stopPropagation();
    settingsPanel.hidden = false;
    settingsBtn?.classList.add('active');
    langPanel.hidden = true;
  });

  /* ── 11. PiP ───────────────────────────────────────────────────── */
  document.getElementById('ovPip')?.addEventListener('click', async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch (err) { console.warn('PiP unavailable', err); }
  });

  /* ── 12. Click-outside closes panels ──────────────────────────── */
  document.addEventListener('click', e => {
    if (!e.target.closest('.ov-panel') && !e.target.closest('.ov-round') && !e.target.closest('.ov-icon')) {
      closePanels();
    }
  });

  /* ── 13. Initial population when a video loads ────────────────── */
  video.addEventListener('loadedmetadata', () => {
    refreshLanguages();
    syncPlayIcon();
  });

  // Expose for debugging / app.js integration
  window.CloudPlayerOverlay = { refreshLanguages, selectLanguage, showOverlay, hideOverlay };
})();

  // Initial state and configuration status.
  configReady();
  renderFolderBrowser();
  loadManualOnly();
  updateCompatCacheStatus();
  restoreSession();
    /* Expose a lookup for the detail sheet (player-overlay.js) */
  window.__cpFindMovie = function(title){
    return movies.find(m => (m.title || '') === title) || null;
  };
  window.playMovie = playMovie;
})();
