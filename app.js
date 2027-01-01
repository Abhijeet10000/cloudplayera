/* CloudPlayer — GitHub Pages static edition. No backend functions, no server proxy. */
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

  // FFmpeg.wasm is loaded only when the browser cannot decode one of
  // CloudPlayer's six allowed video formats.
  const FFMPEG_VERSION = '0.12.10';
  const FFMPEG_PACKAGE_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/umd`;
  // IMPORTANT: use the ESM core build. The UMD core cannot be imported
  // dynamically by FFmpeg's module worker and causes:
  // "failed to import ffmpeg-core.js" / "could not start: undefined".
  const FFMPEG_CORE_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${FFMPEG_VERSION}/dist/esm`;

  let ffmpegInstance = null;
  let ffmpegLoadPromise = null;
  let ffmpegResourceUrls = [];
  let ffmpegLogTail = [];
  let compatibilityBusy = false;
  let currentFallbackAttempted = false;
  let usingConvertedPlayback = false;
  let activeConvertedUrl = '';
  let playbackVersion = 0;

  // Converted copies are cached locally so a movie that needed FFmpeg once
  // can open quickly next time. The original Google Drive file is never changed.
  const CONVERTED_CACHE_DB = 'cloudplayer-converted-cache-v1';
  const CONVERTED_CACHE_VIDEO_STORE = 'videos';
  const CONVERTED_CACHE_META_STORE = 'metadata';
  const MAX_CACHED_VIDEO_BYTES = 750 * 1024 * 1024;
  const MAX_CONVERTED_CACHE_BYTES = 1536 * 1024 * 1024;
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
          db.onversionchange = () => db.close();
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

  async function getCachedConvertedVideo(movie) {
    try {
      const db = await openConvertedCache();
      const key = convertedCacheKey(movie);
      const transaction = db.transaction(
        [CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE],
        'readwrite'
      );
      const done = idbTransactionDone(transaction);
      const videoRequest = transaction.objectStore(CONVERTED_CACHE_VIDEO_STORE).get(key);
      let cachedBlob = null;
      videoRequest.onsuccess = () => {
        const record = videoRequest.result;
        if (record?.blob instanceof Blob && record.blob.size) {
          cachedBlob = record.blob;
          transaction.objectStore(CONVERTED_CACHE_META_STORE).put({
            key,
            size: record.blob.size,
            lastUsed: Date.now(),
            title: movie.title || 'CloudPlayer video'
          });
        }
      };
      videoRequest.onerror = () => {
        try { transaction.abort(); } catch (_) { /* already finished */ }
      };
      await done;
      return cachedBlob;
    } catch (error) {
      console.warn('CloudPlayer local converted-video cache could not be read:', error);
      return null;
    }
  }

  async function trimConvertedVideoCache(db, targetBytes = MAX_CONVERTED_CACHE_BYTES) {
    const readTransaction = db.transaction(CONVERTED_CACHE_META_STORE, 'readonly');
    const readDone = idbTransactionDone(readTransaction);
    const records = await idbRequestResult(
      readTransaction.objectStore(CONVERTED_CACHE_META_STORE).getAll()
    );
    await readDone;

    let totalBytes = records.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
    if (totalBytes <= targetBytes) return;

    records.sort((a, b) => (Number(a.lastUsed) || 0) - (Number(b.lastUsed) || 0));
    const removeKeys = [];
    for (const record of records) {
      if (totalBytes <= targetBytes) break;
      removeKeys.push(record.key);
      totalBytes -= Number(record.size) || 0;
    }

    if (!removeKeys.length) return;
    const deleteTransaction = db.transaction(
      [CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE],
      'readwrite'
    );
    const deleteDone = idbTransactionDone(deleteTransaction);
    const videos = deleteTransaction.objectStore(CONVERTED_CACHE_VIDEO_STORE);
    const metadata = deleteTransaction.objectStore(CONVERTED_CACHE_META_STORE);
    removeKeys.forEach(key => {
      videos.delete(key);
      metadata.delete(key);
    });
    await deleteDone;
  }

  async function saveConvertedVideoToCache(movie, blob) {
    if (!(blob instanceof Blob) || !blob.size || blob.size > MAX_CACHED_VIDEO_BYTES) {
      return false;
    }

    const db = await openConvertedCache();
    const key = convertedCacheKey(movie);
    const record = {
      key,
      blob,
      size: blob.size,
      lastUsed: Date.now(),
      title: movie.title || 'CloudPlayer video'
    };

    try {
      const transaction = db.transaction(
        [CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE],
        'readwrite'
      );
      const done = idbTransactionDone(transaction);
      transaction.objectStore(CONVERTED_CACHE_VIDEO_STORE).put({ key, blob });
      transaction.objectStore(CONVERTED_CACHE_META_STORE).put({
        key, size: blob.size, lastUsed: record.lastUsed, title: record.title
      });
      await done;
    } catch (error) {
      const quotaExceeded =
        error?.name === 'QuotaExceededError' || /quota|storage full/i.test(describeError(error));
      if (!quotaExceeded) throw error;

      // Free older cached copies and retry once if browser quota was reached.
      await trimConvertedVideoCache(db, 0).catch(() => {});
      const retry = db.transaction(
        [CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE],
        'readwrite'
      );
      const retryDone = idbTransactionDone(retry);
      retry.objectStore(CONVERTED_CACHE_VIDEO_STORE).put({ key, blob });
      retry.objectStore(CONVERTED_CACHE_META_STORE).put({
        key, size: blob.size, lastUsed: record.lastUsed, title: record.title
      });
      await retryDone;
    }

    await trimConvertedVideoCache(db).catch(error => {
      console.warn('CloudPlayer cache cleanup could not finish:', error);
    });
    return true;
  }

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

  function savePosition() {
    if (!currentMovie || !Number.isFinite(video.currentTime)) return;
    if (video.ended || video.currentTime < 3) {
      localStorage.removeItem(positionKey(currentMovie));
    } else {
      localStorage.setItem(positionKey(currentMovie), String(video.currentTime));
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

  function showLoading(show, message = 'Loading video…') {
    $('loadingText').textContent = message;
    $('videoLoading').style.display = show ? 'grid' : 'none';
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
      ? 'Connect Google Drive, then browse My Drive or Shared with me using the built-in folder browser. Select a folder (or My Drive itself if your videos are stored at the top level). CloudPlayer supports MP4, MKV, MOV, WebM, AVI and M4V. It tries native browser playback first, then uses FFmpeg WebAssembly in your browser to convert unsupported codecs to H.264/AAC MP4. Large-file conversion can be slow and use substantial memory. No Google Picker API key is required by this version.'
      : 'Before signing in, add your Google OAuth Web Client ID and at least one authorised Gmail address in config.js. Never add an OAuth Client Secret.';

    return ok;
  }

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
        20000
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

  async function fetchAsBlobURL(url, mimeType) {
    let response;
    try {
      response = await fetch(url, { mode: 'cors', cache: 'no-cache' });
    } catch (error) {
      throw new Error(
        `Could not reach the FFmpeg asset CDN. Check your connection or CDN access. ${describeError(error)}`.trim()
      );
    }

    if (!response.ok) {
      throw new Error(`Could not download FFmpeg asset (${response.status}): ${url}`);
    }

    const blob = await response.blob();
    if (!blob.size) {
      throw new Error(`The FFmpeg asset is empty: ${url}`);
    }

    const head = await blob.slice(0, 160).text().catch(() => '');
    if (/^\s*(<!doctype html|<html|<head|<body)/i.test(head)) {
      throw new Error(`The CDN returned an HTML page instead of an FFmpeg file: ${url}`);
    }

    const objectUrl = URL.createObjectURL(new Blob([blob], { type: mimeType }));
    ffmpegResourceUrls.push(objectUrl);
    return objectUrl;
  }

  async function ensureFFmpeg() {
    if (ffmpegInstance) return ffmpegInstance;
    if (ffmpegLoadPromise) return ffmpegLoadPromise;

    ffmpegLoadPromise = (async () => {
      showLoading(true, 'Loading browser video compatibility engine…');

      await loadExternalScript(
        `${FFMPEG_PACKAGE_BASE}/ffmpeg.min.js`,
        () => Boolean(window.FFmpegWASM?.FFmpeg),
        'data-cloudplayer-ffmpeg'
      );

      // FFmpeg's worker is a module worker. It dynamically imports coreURL,
      // so the core must be the ESM build with a default export.
      const [coreURL, wasmURL, classWorkerURL] = await Promise.all([
        fetchAsBlobURL(`${FFMPEG_CORE_BASE}/ffmpeg-core.js`, 'text/javascript'),
        fetchAsBlobURL(`${FFMPEG_CORE_BASE}/ffmpeg-core.wasm`, 'application/wasm'),
        fetchAsBlobURL(`${FFMPEG_PACKAGE_BASE}/814.ffmpeg.js`, 'text/javascript')
      ]);

      const engine = new window.FFmpegWASM.FFmpeg();

      engine.on('log', ({ message }) => {
        if (!message) return;
        ffmpegLogTail.push(String(message));
        if (ffmpegLogTail.length > 12) ffmpegLogTail.shift();
      });

      engine.on('progress', ({ progress }) => {
        if (!compatibilityBusy || !Number.isFinite(progress)) return;
        const percent = Math.max(0, Math.min(100, Math.round(progress * 100)));
        showLoading(true, `Converting video for browser playback… ${percent}%`);
      });

      await engine.load({ coreURL, wasmURL, classWorkerURL });

      ffmpegInstance = engine;
      return engine;
    })().catch(error => {
      ffmpegLoadPromise = null;
      ffmpegInstance = null;
      const detail = describeError(error);
      console.error('CloudPlayer FFmpeg initialisation failed:', error);
      throw new Error(
        `The compatibility engine could not start: ${detail || 'Unknown FFmpeg initialisation error.'}`
      );
    });

    return ffmpegLoadPromise;
  }

  async function getMovieFileForConversion(movie) {
    showLoading(true, 'Downloading video from Google Drive for compatibility conversion…');

    let response;
    try {
      response = await fetch(movie.url, { method: 'GET', cache: 'no-store' });
    } catch (error) {
      throw new Error(`Could not fetch the movie stream. ${describeError(error)}`);
    }

    if (!response.ok) {
      let detail = '';
      try {
        detail = (await response.clone().text()).slice(0, 180);
      } catch (_) { /* Ignore body read failures. */ }
      throw new Error(`Movie download returned HTTP ${response.status}. ${detail}`);
    }

    const contentType = (response.headers.get('content-type') || movie.mimeType || '').toLowerCase();
    const blob = await response.blob();

    if (!blob.size) {
      throw new Error('Google Drive returned an empty video file.');
    }

    if (/text\/html|application\/json/.test(contentType)) {
      const detail = (await blob.slice(0, 180).text()).replace(/\s+/g, ' ');
      throw new Error(`Google Drive returned a web page instead of video data. ${detail}`);
    }

    const sizeMiB = blob.size / (1024 * 1024);
    if (
      sizeMiB > 700 &&
      !window.confirm(
        `This video is ${Math.round(sizeMiB)} MB. Browser conversion can use substantial memory and may be slow. Continue?`
      )
    ) {
      throw new Error('Compatibility conversion was cancelled.');
    }

    if (blob.size > 1800 * 1024 * 1024) {
      throw new Error(
        'This file is larger than 1.8 GB. Browser conversion may exceed WebAssembly/browser memory limits.'
      );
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

  async function openConvertedBlob(movie, convertedBlob, requestedVersion, fromCache = false) {
    if (requestedVersion !== playbackVersion || currentMovie !== movie) return;
    if (activeConvertedUrl) URL.revokeObjectURL(activeConvertedUrl);

    activeConvertedUrl = URL.createObjectURL(convertedBlob);
    usingConvertedPlayback = true;
    video.pause();

    video.addEventListener(
      'loadedmetadata',
      () => {
        if (requestedVersion !== playbackVersion || currentMovie !== movie) return;
        applyAspectRatio($('aspectRatio').value, false);
        const saved = getPosition(movie);
        if (saved > 0 && saved < video.duration - 5) video.currentTime = saved;
        $('duration').textContent = fmt(video.duration);
        showLoading(false);
      },
      { once: true }
    );

    video.src = activeConvertedUrl;
    video.load();
    showLoading(true, fromCache ? 'Opening saved compatible copy…' : 'Converted successfully. Opening video…');

    try {
      await video.play();
    } catch (_) {
      if (requestedVersion === playbackVersion) {
        showLoading(false);
        toast(fromCache ? 'Saved copy is ready. Press Play to start.' : 'Video converted. Press Play to start.');
      }
    }
  }

  async function convertForBrowserPlayback(movie, requestedVersion) {
    if (compatibilityBusy) return;

    compatibilityBusy = true;
    ffmpegLogTail = [];

    let engine = null;
    let mounted = false;
    let inputPath = '';
    const outputPath = `/output/cloudplayer-${Date.now()}.mp4`;

    try {
      const inputFile = await getMovieFileForConversion(movie);
      if (requestedVersion !== playbackVersion) return;

      engine = await ensureFFmpeg();
      if (requestedVersion !== playbackVersion) return;

      await engine.createDir('/input').catch(() => {});
      await engine.createDir('/output').catch(() => {});
      inputPath = `/input/${inputFile.name}`;

      // WORKERFS avoids copying a large source file into the WASM heap.
      try {
        await engine.mount('WORKERFS', { files: [inputFile] }, '/input');
        mounted = true;
      } catch (mountError) {
        console.warn('WORKERFS mount unavailable; using a memory copy:', mountError);
        await engine.writeFile(inputPath, new Uint8Array(await inputFile.arrayBuffer()));
      }

      showLoading(true, 'Preparing compatible H.264/AAC video…');

      const exitCode = await engine.exec([
        '-hide_banner', '-y', '-i', inputPath,
        '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k',
        '-threads', '1', '-movflags', '+faststart', '-f', 'mp4', outputPath
      ]);

      if (requestedVersion !== playbackVersion) return;

      if (exitCode !== 0) {
        const detail = ffmpegLogTail.slice(-4).join(' | ');
        throw new Error(`FFmpeg could not convert this file. ${detail}`);
      }

      showLoading(true, 'Finishing converted video…');

      const output = await engine.readFile(outputPath);
      if (!output || !output.byteLength) {
        throw new Error('The conversion completed but produced an empty video.');
      }

      const outputBytes = output.buffer.slice(
        output.byteOffset,
        output.byteOffset + output.byteLength
      );
      const convertedBlob = new Blob([outputBytes], { type: 'video/mp4' });

      // Save a local copy in the background. This does not delay playback;
      // the next time this movie is opened, CloudPlayer can skip FFmpeg.
      saveConvertedVideoToCache(movie, convertedBlob).catch(error => {
        console.warn('CloudPlayer could not cache the converted video:', error);
      });

      await openConvertedBlob(movie, convertedBlob, requestedVersion, false);
    } catch (error) {
      if (requestedVersion === playbackVersion) {
        usingConvertedPlayback = false;
        const message = describeError(error);
        console.error('CloudPlayer compatibility conversion failed:', error, ffmpegLogTail);
        showLoading(true, `Could not play this video: ${message}`);
        toast(`Compatibility conversion failed: ${message}`);
      }
    } finally {
      if (engine) {
        try { await engine.deleteFile(outputPath); } catch (_) { /* Output may not exist. */ }

        if (mounted) {
          try { await engine.unmount('/input'); } catch (_) { /* Ignore cleanup failures. */ }
        } else if (inputPath) {
          try { await engine.deleteFile(inputPath); } catch (_) { /* Ignore cleanup failures. */ }
        }
      }
      compatibilityBusy = false;
    }
  }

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

    sendTokenToWorker();
  }

  function sendTokenToWorker() {
    const worker =
      navigator.serviceWorker?.controller || serviceWorkerRegistration?.active;
    if (worker && token && tokenExpiry > Date.now()) {
      worker.postMessage({ type: 'CP_SET_TOKEN', token, expiresAt: tokenExpiry });
    }
  }

  function clearWorkerToken() {
    const worker =
      navigator.serviceWorker?.controller || serviceWorkerRegistration?.active;
    worker?.postMessage({ type: 'CP_CLEAR_TOKEN' });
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
      savePosition();
      pendingResumeOnReconnect = Boolean(currentMovie?.driveId);
      token = '';
      tokenExpiry = 0;
      sessionStorage.removeItem('cp_access_token');
      sessionStorage.removeItem('cp_token_expiry');
      clearWorkerToken();
      setDriveStatus('Google session expired. Reconnect / Refresh Session.', false);
      toast('Google session expired. Reconnect to continue playback.');
      showLoading(true, 'Google session expired. Reconnect to continue.');
    } else if (data.type === 'CP_STREAM_ERROR') {
      showLoading(true, data.message || 'Google Drive streaming error.');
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
      $('driveAccountStatus').textContent =
        'Unauthorised account. Sign in with an authorised Gmail address.';
      $('cloudStatus').textContent = '● Unauthorised account';
      $('unauthorisedScreen').hidden = false;
      throw new Error(
        'Unauthorised account. This Google email is not on the CloudPlayer allowlist.'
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
      accountEmail = await verifyAccount(token);
      driveConnected = true;

      $('unauthorisedScreen').hidden = true;
      saveSession();
      sendTokenToWorker();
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
        corpora: 'user',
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

  function openFolderPicker() {
    requireToken();

    return new Promise((resolve, reject) => {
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
      document.body.append(overlay);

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

  function formatBytes(value) {
    if (!Number.isFinite(value) || value <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let size = value;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
      size /= 1024;
      index++;
    }
    return `${size.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
  }

  async function chooseFolder() {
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
        q: `'${folder.id.replace(/'/g, "\\'")}' in parents and trashed = false`,
        pageSize: '1000',
        orderBy: 'folder,name',
        fields:
          'nextPageToken,files(id,name,mimeType,modifiedTime,size,parents,driveId,capabilities(canDownload))',
        corpora: 'user',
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

  function fileExtension(name) {
    return String(name || '').split('.').pop().toLowerCase();
  }

  function baseName(name) {
    return String(name || '').replace(/\.[^.]+$/, '').trim().toLowerCase();
  }

  function renderFolderBrowser() {
    const current = currentFolder();
    const names = folderStack.map(item => item.name || 'Folder');

    $('folderCrumb').textContent = current
      ? `Drive / ${names.join(' / ')}`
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
          )}?fields=id,name,mimeType`
        );
        folder.name = metadata.name || folder.name || 'Movies';
        folderStack[folderStack.length - 1] = folder;
        writeJSON('cp_folder_stack', folderStack);
      } catch (_) { /* The list request below will provide the actionable error if access is missing. */ }
    }

    showLibrarySkeleton();
    $('cloudStatus').textContent = '● Loading Drive';

    try {
      const raw = await listFolder(folder);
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
          url: new URL(`./stream/${encodeURIComponent(file.id)}`, document.baseURI).href,
          subtitle: subtitle
            ? new URL(`./stream/${encodeURIComponent(subtitle.id)}`, document.baseURI).href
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
      toast(describeError(error) || 'Could not list this Drive folder.');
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
    if (currentMovie?.driveId) {
      savePosition();
      video.pause();
      video.removeAttribute('src');
      video.load();
      currentMovie = null;
      $('videoEmpty').style.display = 'grid';
      $('playingTitle').textContent = 'No movie selected';
      $('playingMeta').textContent = 'Choose a movie from Home or Movies.';
    }

    const oldToken = token;
    if (oldToken && window.google?.accounts?.oauth2?.revoke) {
      try {
        google.accounts.oauth2.revoke(oldToken, () => {});
      } catch (_) { /* Best effort. */ }
    }

    clearSession();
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
      accountEmail = await verifyAccount(token);
      driveConnected = true;
      sendTokenToWorker();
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

  // Aspect ratio choices: source shape is preserved by default.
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
      chosen === 'original' && video.videoWidth && video.videoHeight
        ? `${video.videoWidth} / ${video.videoHeight}`
        : settings.ratio || '16 / 9';

    video.style.objectFit = settings.fit;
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

  async function playMovie(movie) {
    if (!movie?.url) return;

    playbackVersion += 1;
    currentFallbackAttempted = false;
    usingConvertedPlayback = false;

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

    savePosition();
    currentMovie = movie;
    remember(movie);
    setPage('player');

    $('videoEmpty').style.display = 'none';
    $('playingTitle').textContent = movie.title;
    $('playingMeta').textContent = `${movie.source || 'Movie'} • CloudPlayer`;
    updateHeart();

    showLoading(true);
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

    const thisPlayback = playbackVersion;

    // A movie converted before can be opened from IndexedDB without
    // downloading and converting the original file again.
    showLoading(true, 'Checking for a saved compatible copy…');
    const cachedBlob = await getCachedConvertedVideo(movie);
    if (thisPlayback !== playbackVersion || currentMovie !== movie) return;

    if (cachedBlob) {
      currentFallbackAttempted = true;
      await openConvertedBlob(movie, cachedBlob, thisPlayback, true);
      render();
      return;
    }

    video.src = movie.url;
    video.load();

    video.addEventListener(
      'loadedmetadata',
      () => {
        if (thisPlayback !== playbackVersion || currentMovie !== movie) return;

        applyAspectRatio($('aspectRatio').value, false);

        const saved = getPosition(movie);
        if (saved > 0 && saved < video.duration - 5) {
          video.currentTime = saved;
          toast(`Resumed at ${fmt(saved)}`);
        }

        $('duration').textContent = fmt(video.duration);
        showLoading(false);
      },
      { once: true }
    );

    try {
      await video.play();
    } catch (_) {
      toast('Press Play to start this video.');
    }

    render();
  }

  async function reloadCurrentMovie() {
    if (!currentMovie?.driveId) return;

    const saved =
      Number.isFinite(video.currentTime) && video.currentTime > 0
        ? video.currentTime
        : getPosition(currentMovie);

    const movie = currentMovie;

    video.pause();
    video.src = movie.url;
    video.load();

    video.addEventListener(
      'loadedmetadata',
      async () => {
        if (saved > 0 && saved < video.duration - 2) {
          video.currentTime = saved;
        }
        showLoading(false);

        try {
          await video.play();
        } catch (_) {
          toast('Session refreshed. Press Play to resume.');
        }
      },
      { once: true }
    );

    showLoading(true, 'Reconnecting to Google Drive…');
  }

  function updateHeart() {
    const active = currentMovie && isFavourite(currentMovie);
    $('favoriteBtn').classList.toggle('fav', Boolean(active));
    $('favoriteBtn').textContent = active ? '♥' : '♡';
    $('favoriteBtn').title = active
      ? 'Remove from favourites'
      : 'Add to favourites';
  }

  // Player controls and keyboard shortcuts.
  $('playPause').addEventListener('click', () => {
    if (!currentMovie) return toast('Choose a movie first.');
    if (video.paused) {
      video.play().catch(() => toast('Playback could not start.'));
    } else {
      video.pause();
    }
  });

  video.addEventListener('play', () => {
    $('playPause').textContent = 'Ⅱ';
  });

  video.addEventListener('pause', () => {
    $('playPause').textContent = '▶';
  });

  $('back10').addEventListener('click', () => {
    video.currentTime = Math.max(0, video.currentTime - 10);
  });

  $('forward10').addEventListener('click', () => {
    if (Number.isFinite(video.duration)) {
      video.currentTime = Math.min(video.duration, video.currentTime + 10);
    }
  });

  video.addEventListener('timeupdate', () => {
    if (video.duration) {
      $('seek').value = String(
        Math.round((video.currentTime / video.duration) * 1000)
      );
      $('currentTime').textContent = fmt(video.currentTime);
      $('duration').textContent = fmt(video.duration);
    }
    savePosition();
  });

  video.addEventListener('loadeddata', () => showLoading(false));
  video.addEventListener('waiting', () => showLoading(true, 'Buffering…'));
  video.addEventListener('playing', () => showLoading(false));

  video.addEventListener('error', () => {
    if (currentMovie?.driveId && (!token || tokenExpiry <= Date.now())) {
      pendingResumeOnReconnect = true;
      setDriveStatus('Google session expired. Reconnect / Refresh Session.', false);
      $('reconnectBanner').classList.add('show');
      $('playerReconnectBanner')?.classList.add('show');
      showLoading(true, 'Google session expired. Reconnect to continue.');
      return;
    }

    const errorCode = video.error?.code || 0;

    if (
      (errorCode === 3 || errorCode === 4) &&
      currentMovie &&
      !usingConvertedPlayback &&
      !currentFallbackAttempted
    ) {
      currentFallbackAttempted = true;
      const version = playbackVersion;
      showLoading(
        true,
        'This file needs compatibility mode. Starting browser conversion…'
      );
      convertForBrowserPlayback(currentMovie, version);
      return;
    }

    const details = video.error?.message ? ` (${video.error.message})` : '';
    const message = usingConvertedPlayback
      ? `The converted MP4 could not be decoded by this browser${details}.`
      : errorCode === 2
        ? `The video stream could not be downloaded. Check Google Drive access and your connection${details}.`
        : `Playback failed (media error ${errorCode}). Try another file or use a supported H.264/AAC video${details}.`;

    showLoading(true, message);
    toast(message);
  });

  $('seek').addEventListener('input', () => {
    if (video.duration) {
      video.currentTime = (Number($('seek').value) / 1000) * video.duration;
    }
  });

  $('volume').addEventListener('input', () => {
    video.volume = Number($('volume').value);
    video.muted = video.volume === 0;
    updateMute();
  });

  $('mute').addEventListener('click', () => {
    video.muted = !video.muted;
    updateMute();
  });

  function updateMute() {
    $('mute').textContent = video.muted || video.volume === 0 ? '🔇' : '🔊';
  }

  $('speed').addEventListener('change', () => {
    video.playbackRate = Number($('speed').value);
    toast(`Playback speed ${$('speed').value}x`);
  });

  $('aspectRatio').addEventListener('change', () =>
    applyAspectRatio($('aspectRatio').value, true)
  );

  applyAspectRatio(localStorage.getItem('cp_aspect_ratio') || 'original');

  $('cc').addEventListener('click', () => {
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

  // Navigation, search, folder browsing and settings controls.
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
      video.paused ? video.play() : video.pause();
    }

    if (event.key === 'ArrowLeft' && currentMovie) {
      video.currentTime = Math.max(0, video.currentTime - 10);
    }

    if (event.key === 'ArrowRight' && currentMovie && Number.isFinite(video.duration)) {
      video.currentTime = Math.min(video.duration, video.currentTime + 10);
    }

    if (event.key.toLowerCase() === 'f' && currentMovie) $('fullscreen').click();
    if (event.key.toLowerCase() === 'm' && currentMovie) $('mute').click();
  });

  window.addEventListener('beforeunload', () => {
    savePosition();
    if (activeConvertedUrl) URL.revokeObjectURL(activeConvertedUrl);
    ffmpegResourceUrls.forEach(url => URL.revokeObjectURL(url));
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') savePosition();
  });

  // Initial state and configuration status.
  configReady();
  renderFolderBrowser();
  loadManualOnly();
  restoreSession();
})();
