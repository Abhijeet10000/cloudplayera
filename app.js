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

  const FFMPEG_VERSION = '0.12.10';
  const FFMPEG_PACKAGE_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/umd`;
  const FFMPEG_CORE_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${FFMPEG_VERSION}/dist/esm`;

  let ffmpegInstance = null;
  let ffmpegLoadPromise = null;
  let ffmpegResourceUrls = [];
  let ffmpegLogTail = [];
  const activeConversionJobs = new Map();
  let currentFallbackAttempted = false;
  let usingConvertedPlayback = false;
  let activeConvertedUrl = '';
  let playbackVersion = 0;
  let conversionStage = '';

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
      const readTx = db.transaction(CONVERTED_CACHE_VIDEO_STORE, 'readonly');
      const record = await idbRequestResult(readTx.objectStore(CONVERTED_CACHE_VIDEO_STORE).get(key));
      await idbTransactionDone(readTx);

      if (!(record?.blob instanceof Blob) || !record.blob.size) return null;

      const metaTx = db.transaction(CONVERTED_CACHE_META_STORE, 'readwrite');
      metaTx.objectStore(CONVERTED_CACHE_META_STORE).put({
        key,
        size: record.blob.size,
        lastUsed: Date.now(),
        title: movie.title || 'CloudPlayer video'
      });
      await idbTransactionDone(metaTx).catch(() => {});
      return record.blob;
    } catch (error) {
      console.warn('CloudPlayer local converted-video cache could not be read:', error);
      return null;
    }
  }

  async function trimConvertedVideoCache(db, targetBytes = MAX_CONVERTED_CACHE_BYTES) {
    const readTransaction = db.transaction(CONVERTED_CACHE_META_STORE, 'readonly');
    const records = await idbRequestResult(
      readTransaction.objectStore(CONVERTED_CACHE_META_STORE).getAll()
    );
    await idbTransactionDone(readTransaction);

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
    const videos = deleteTransaction.objectStore(CONVERTED_CACHE_VIDEO_STORE);
    const metadata = deleteTransaction.objectStore(CONVERTED_CACHE_META_STORE);
    removeKeys.forEach(key => {
      videos.delete(key);
      metadata.delete(key);
    });
    await idbTransactionDone(deleteTransaction);
  }

  async function saveConvertedVideoToCache(movie, blob) {
    if (!(blob instanceof Blob) || !blob.size || blob.size > MAX_CACHED_VIDEO_BYTES) {
      return { saved: false, reason: 'size-limit' };
    }

    try {
      const db = await openConvertedCache();
      const key = convertedCacheKey(movie);
      const lastUsed = Date.now();
      const title = movie.title || 'CloudPlayer video';

      try {
        const transaction = db.transaction(
          [CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE],
          'readwrite'
        );
        transaction.objectStore(CONVERTED_CACHE_VIDEO_STORE).put({ key, blob });
        transaction.objectStore(CONVERTED_CACHE_META_STORE).put({
          key, size: blob.size, lastUsed, title
        });
        await idbTransactionDone(transaction);
      } catch (error) {
        const quotaExceeded =
          error?.name === 'QuotaExceededError' || /quota|storage full/i.test(describeError(error));
        if (!quotaExceeded) throw error;

        await trimConvertedVideoCache(db, 0).catch(() => {});
        const retry = db.transaction(
          [CONVERTED_CACHE_VIDEO_STORE, CONVERTED_CACHE_META_STORE],
          'readwrite'
        );
        retry.objectStore(CONVERTED_CACHE_VIDEO_STORE).put({ key, blob });
        retry.objectStore(CONVERTED_CACHE_META_STORE).put({
          key, size: blob.size, lastUsed, title
        });
        await idbTransactionDone(retry);
      }

      await trimConvertedVideoCache(db).catch(error => {
        console.warn('CloudPlayer cache cleanup could not finish:', error);
      });
      return { saved: true };
    } catch (error) {
      console.warn('CloudPlayer could not cache the converted video:', error);
      return { saved: false, reason: describeError(error) };
    }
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

  function showLoading(show, message = 'Loading video…', stage = '') {
    conversionStage = stage;
    $('loadingText').textContent = stage ? `[${stage}] ${message}` : message;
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
      ? 'Connect Google Drive, then browse My Drive or Shared with me using the built-in folder browser. CloudPlayer streams directly first, attempts lossless remuxing before re-encoding, and caches converted copies locally when space allows.'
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
        `Could not reach the FFmpeg asset CDN. ${describeError(error)}`.trim()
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
      showLoading(true, 'Loading browser video compatibility engine…', 'FFmpeg');

      await loadExternalScript(
        `${FFMPEG_PACKAGE_BASE}/ffmpeg.min.js`,
        () => Boolean(window.FFmpegWASM?.FFmpeg),
        'data-cloudplayer-ffmpeg'
      );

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
        if (!Number.isFinite(progress)) return;
        const percent = Math.max(0, Math.min(100, Math.round(progress * 100)));
        showLoading(true, `Converting video for browser playback… ${percent}%`, 'Conversion');
      });

      await engine.load({ coreURL, wasmURL, classWorkerURL });

      ffmpegInstance = engine;
      return engine;
    })().catch(error => {
      ffmpegLoadPromise = null;
      ffmpegInstance = null;
      throw new Error(
        `The compatibility engine could not start: ${describeError(error)}`
      );
    });

    return ffmpegLoadPromise;
  }

  async function getMovieFileForConversion(movie, requestedVersion) {
    showLoading(true, 'Downloading source media for compatibility check…', 'Download');

    let response;
    try {
      response = await fetch(movie.url, { method: 'GET', cache: 'no-store' });
    } catch (error) {
      throw new Error(`Could not fetch the movie stream. ${describeError(error)}`);
    }

    if (!response.ok) {
      throw new Error(`Movie download returned HTTP ${response.status}.`);
    }

    const total = Number(response.headers.get('content-length') || 0);
    const reader = response.body?.getReader();
    const chunks = [];
    let received = 0;

    if (reader) {
      while (true) {
        if (requestedVersion !== playbackVersion) {
          throw new Error('Playback switched to another file.');
        }
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        if (total > 0) {
          const pct = Math.min(100, Math.round((received / total) * 100));
          showLoading(true, `Downloading source media… ${pct}%`, 'Download');
        }
      }
    }

    const blob = new Blob(chunks, {
      type: response.headers.get('content-type') || movie.mimeType || 'application/octet-stream'
    });

    if (!blob.size) {
      throw new Error('Google Drive returned an empty video file.');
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
      throw new Error('This file is larger than 1.8 GB and exceeds browser memory limits.');
    }

    const originalName = String(movie.name || movie.title || 'cloudplayer-video')
      .replace(/[^a-zA-Z0-9._-]/g, '_');
    const inputName = /\.[a-z0-9]{2,5}$/i.test(originalName)
      ? originalName
      : `${originalName}.${fileExtension(movie.name || movie.title) || 'video'}`;

    return new File([blob], inputName, { type: blob.type });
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
    showLoading(
      true,
      fromCache ? 'Opening saved compatible copy…' : 'Opening compatible stream…',
      'Playback'
    );

    try {
      await video.play();
    } catch (_) {
      if (requestedVersion === playbackVersion) {
        showLoading(false);
        toast('Compatible copy is ready. Press Play to start.');
      }
    }
  }

  async function runConversionJob(movie, requestedVersion) {
    const inputFile = await getMovieFileForConversion(movie, requestedVersion);
    if (requestedVersion !== playbackVersion) return null;

    const engine = await ensureFFmpeg();
    if (requestedVersion !== playbackVersion) return null;

    await engine.createDir('/input').catch(() => {});
    await engine.createDir('/output').catch(() => {});
    const inputPath = `/input/${inputFile.name}`;
    const remuxPath = `/output/remux-${Date.now()}.mp4`;
    const transcodePath = `/output/out-${Date.now()}.mp4`;
    let mounted = false;

    try {
      try {
        await engine.mount('WORKERFS', { files: [inputFile] }, '/input');
        mounted = true;
      } catch (_) {
        await engine.writeFile(inputPath, new Uint8Array(await inputFile.arrayBuffer()));
      }

      // 1. Try lossless remux (-c copy) first
      showLoading(true, 'Testing lossless remux (-c copy)…', 'Remux');
      const remuxExit = await engine.exec([
        '-hide_banner', '-y', '-i', inputPath,
        '-c', 'copy', '-movflags', '+faststart', remuxPath
      ]);

      let outputPath = remuxPath;
      if (remuxExit !== 0) {
        // 2. Selective re-encode only when remux fails
        ffmpegLogTail = [];
        showLoading(true, 'Converting incompatible stream (H.264/AAC)…', 'Conversion');
        const transcodeExit = await engine.exec([
          '-hide_banner', '-y', '-i', inputPath,
          '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24',
          '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
          '-threads', '1', '-movflags', '+faststart', '-f', 'mp4', transcodePath
        ]);
        if (transcodeExit !== 0) {
          throw new Error(`FFmpeg could not convert this file. ${ffmpegLogTail.slice(-4).join(' | ')}`);
        }
        outputPath = transcodePath;
      }

      const output = await engine.readFile(outputPath);
      if (!output?.byteLength) {
        throw new Error('Conversion produced an empty file.');
      }

      const blob = new Blob(
        [output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength)],
        { type: 'video/mp4' }
      );

      const cacheResult = await saveConvertedVideoToCache(movie, blob);
      if (!cacheResult.saved && cacheResult.reason !== 'size-limit') {
        toast('Playing converted file (local cache skipped due to storage limit).');
      }
      return blob;
    } finally {
      await engine.deleteFile(remuxPath).catch(() => {});
      await engine.deleteFile(transcodePath).catch(() => {});
      if (mounted) {
        await engine.unmount('/input').catch(() => {});
      } else {
        await engine.deleteFile(inputPath).catch(() => {});
      }
    }
  }

  async function convertForBrowserPlayback(movie, requestedVersion) {
    const jobKey = convertedCacheKey(movie);
    if (activeConversionJobs.has(jobKey)) {
      showLoading(true, 'Waiting for active compatibility job…', 'Conversion');
      const sharedBlob = await activeConversionJobs.get(jobKey);
      if (sharedBlob) await openConvertedBlob(movie, sharedBlob, requestedVersion, false);
      return;
    }

    const jobPromise = runConversionJob(movie, requestedVersion).finally(() => {
      activeConversionJobs.delete(jobKey);
    });
    activeConversionJobs.set(jobKey, jobPromise);

    try {
      const convertedBlob = await jobPromise;
      if (convertedBlob && requestedVersion === playbackVersion) {
        await openConvertedBlob(movie, convertedBlob, requestedVersion, false);
      }
    } catch (error) {
      if (requestedVersion === playbackVersion) {
        usingConvertedPlayback = false;
        const message = describeError(error);
        showLoading(true, `Could not play this video: ${message}`, 'Error');
        toast(`Compatibility conversion failed: ${message}`);
      }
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
      throw new Error('This browser does not support Service Workers. Use HTTPS.');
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

    sendTokenToWorker();
  }

  function sendTokenToWorker() {
    const worker = navigator.serviceWorker?.controller || serviceWorkerRegistration?.active;
    if (worker && token && tokenExpiry > Date.now()) {
      worker.postMessage({ type: 'CP_SET_TOKEN', token, expiresAt: tokenExpiry });
    }
  }

  function clearWorkerToken() {
    const worker = navigator.serviceWorker?.controller || serviceWorkerRegistration?.active;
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
      showLoading(true, 'Google session expired. Reconnect to continue.', 'Auth');
    } else if (data.type === 'CP_STREAM_ERROR') {
      showLoading(true, data.message || 'Google Drive streaming error.', 'Stream');
      toast(data.message || 'Google Drive streaming error.');
    }
  });

  async function verifyAccount(accessToken) {
    const response = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store'
    });

    if (!response.ok) {
      throw new Error('Google could not verify the signed-in account.');
    }

    const user = await response.json();
    const email = String(user.email || '').trim().toLowerCase();
    const allowed = (CONFIG.ALLOWED_EMAILS || []).map(value =>
      String(value).trim().toLowerCase()
    );

    if (!user.email_verified || !allowed.includes(email)) {
      try { google.accounts.oauth2.revoke(accessToken, () => {}); } catch (_) {}
      clearSession();
      $('driveAccountStatus').textContent = 'Unauthorised account.';
      $('cloudStatus').textContent = '● Unauthorised account';
      $('unauthorisedScreen').hidden = false;
      throw new Error('Unauthorised account. This Google email is not on the CloudPlayer allowlist.');
    }

    return user.email;
  }

  function saveSession() {
    try {
      sessionStorage.setItem('cp_access_token', token);
      sessionStorage.setItem('cp_token_expiry', String(tokenExpiry));
      sessionStorage.setItem('cp_account_email', accountEmail);
    } catch (_) {}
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
            reject(new Error(response.error_description || response.error || 'Google sign-in cancelled.'));
            return;
          }
          resolve(response);
        },
        error_callback: error => reject(new Error(error?.message || 'Google sign-in failed.'))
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

      if (pendingResumeOnReconnect && currentMovie?.driveId) {
        pendingResumeOnReconnect = false;
        await reloadCurrentMovie();
      } else if (folderId) {
        await loadDriveFolder();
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
      clearWorkerToken();
      setDriveStatus('Google session expired. Reconnect / Refresh Session.', false);
      throw new Error('Google session expired. Reconnect to continue.');
    }
    if (!response.ok) {
      throw new Error(`Google Drive API returned ${response.status}.`);
    }
    return response.json();
  }

  function fileExtension(name) {
    return String(name || '').split('.').pop().toLowerCase();
  }

  function baseName(name) {
    return String(name || '').replace(/\.[^.]+$/, '').trim().toLowerCase();
  }

  function isVideoFile(file) {
    return Boolean(file && VIDEO_EXTENSIONS.has(fileExtension(file.name)));
  }

  function currentFolder() {
    return folderStack[folderStack.length - 1] || (folderId ? { id: folderId, name: 'Movies' } : null);
  }

  function renderFolderBrowser() {
    const current = currentFolder();
    const names = folderStack.map(item => item.name || 'Folder');
    $('folderCrumb').textContent = current ? `Drive / ${names.join(' / ')}` : 'Choose a Google Drive folder in Settings';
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
    $('folderHint').textContent = childFolders.length ? 'Open a subfolder to browse its videos.' : 'No subfolders in this location.';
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

  async function listFolder(folder) {
    const allFiles = [];
    let pageToken = '';
    do {
      const params = new URLSearchParams({
        q: `'${folder.id.replace(/'/g, "\\'")}' in parents and trashed = false`,
        pageSize: '1000',
        orderBy: 'folder,name',
        fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,size,parents,driveId)',
        corpora: 'user',
        spaces: 'drive',
        includeItemsFromAllDrives: 'true',
        supportsAllDrives: 'true'
      });
      if (pageToken) params.set('pageToken', pageToken);
      const result = await driveApi(`https://www.googleapis.com/drive/v3/files?${params.toString()}`);
      allFiles.push(...(result.files || []));
      pageToken = result.nextPageToken || '';
    } while (pageToken);
    return allFiles;
  }

  async function loadDriveFolder() {
    if (!driveConnected) return;
    requireToken();
    const folder = currentFolder();
    if (!folder) return;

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
      const subtitles = raw.filter(file => SUBTITLE_EXTENSIONS.has(fileExtension(file.name)));
      const subtitleByName = new Map(subtitles.map(file => [baseName(file.name), file]));

      const driveMovies = videos.map(file => {
        const subtitle = subtitleByName.get(baseName(file.name));
        return {
          title: file.name.replace(/\.[^.]+$/, ''),
          name: file.name,
          driveId: file.id,
          url: new URL(`./stream/${encodeURIComponent(file.id)}`, document.baseURI).href,
          subtitle: subtitle ? new URL(`./stream/${encodeURIComponent(subtitle.id)}`, document.baseURI).href : null,
          subtitleId: subtitle?.id || null,
          source: 'Google Drive',
          created: Date.parse(file.modifiedTime || '') || 0,
          modifiedTime: file.modifiedTime || '',
          size: Number(file.size) || 0,
          mimeType: file.mimeType || ''
        };
      });

      const manual = manualMovies.map(movie => ({ ...movie, source: 'Manual', created: movie.created || 0 }));
      const merged = new Map();
      [...driveMovies, ...manual].forEach(movie => merged.set(movieKey(movie), movie));
      movies = [...merged.values()];

      renderFolderBrowser();
      render();
      $('cloudStatus').textContent = `● ${videos.length} Drive movies`;
      setDriveStatus(`Connected as ${accountEmail} · ${videos.length} movie(s) found`, true);
    } catch (error) {
      renderFolderBrowser();
      movies = manualMovies.map(movie => ({ ...movie, source: 'Manual' }));
      render();
      $('cloudStatus').textContent = '● Drive load failed';
      toast(describeError(error) || 'Could not list this Drive folder.');
    }
  }

  function loadManualOnly() {
    movies = manualMovies.map(movie => ({ ...movie, source: 'Manual', created: movie.created || 0 }));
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
      try { google.accounts.oauth2.revoke(oldToken, () => {}); } catch (_) {}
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
      setDriveStatus('Not connected. Sign in with Google to load your Drive movies.', false);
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
      setDriveStatus(describeError(error) || 'Session expired. Reconnect Google Drive.', false);
    }
  }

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
      toast(chosen === 'original' ? 'Original movie aspect ratio' : `${settings.label} framing applied`);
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

    video.querySelectorAll('track').forEach(track => track.remove());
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

    // 1. Start native streaming immediately (no blocking cache lookup first)
    showLoading(true, 'Connecting to stream…', 'Playback');
    video.preload = 'metadata';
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
      // If native stream failed immediately and a cached copy exists, open it
      const cachedBlob = await getCachedConvertedVideo(movie);
      if (thisPlayback === playbackVersion && cachedBlob) {
        currentFallbackAttempted = true;
        await openConvertedBlob(movie, cachedBlob, thisPlayback, true);
      } else {
        showLoading(false);
      }
    }

    render();
  }

  async function reloadCurrentMovie() {
    if (!currentMovie?.driveId) return;
    const saved = Number.isFinite(video.currentTime) && video.currentTime > 0
      ? video.currentTime
      : getPosition(currentMovie);
    const movie = currentMovie;
    video.pause();
    video.src = movie.url;
    video.load();
    video.addEventListener(
      'loadedmetadata',
      async () => {
        if (saved > 0 && saved < video.duration - 2) video.currentTime = saved;
        showLoading(false);
        try { await video.play(); } catch (_) {}
      },
      { once: true }
    );
    showLoading(true, 'Reconnecting to Google Drive…', 'Auth');
  }

  function updateHeart() {
    const active = currentMovie && isFavourite(currentMovie);
    $('favoriteBtn').classList.toggle('fav', Boolean(active));
    $('favoriteBtn').textContent = active ? '♥' : '♡';
  }

  $('playPause').addEventListener('click', () => {
    if (!currentMovie) return toast('Choose a movie first.');
    video.paused ? video.play().catch(() => toast('Playback could not start.')) : video.pause();
  });
  video.addEventListener('play', () => { $('playPause').textContent = 'Ⅱ'; });
  video.addEventListener('pause', () => { $('playPause').textContent = '▶'; });
  $('back10').addEventListener('click', () => { video.currentTime = Math.max(0, video.currentTime - 10); });
  $('forward10').addEventListener('click', () => {
    if (Number.isFinite(video.duration)) video.currentTime = Math.min(video.duration, video.currentTime + 10);
  });
  video.addEventListener('timeupdate', () => {
    if (video.duration) {
      $('seek').value = String(Math.round((video.currentTime / video.duration) * 1000));
      $('currentTime').textContent = fmt(video.currentTime);
      $('duration').textContent = fmt(video.duration);
    }
    savePosition();
  });
  video.addEventListener('loadeddata', () => showLoading(false));
  video.addEventListener('waiting', () => showLoading(true, 'Buffering…', 'Playback'));
  video.addEventListener('playing', () => showLoading(false));

  video.addEventListener('error', async () => {
    if (currentMovie?.driveId && (!token || tokenExpiry <= Date.now())) {
      pendingResumeOnReconnect = true;
      setDriveStatus('Google session expired. Reconnect / Refresh Session.', false);
      $('reconnectBanner').classList.add('show');
      $('playerReconnectBanner')?.classList.add('show');
      showLoading(true, 'Google session expired. Reconnect to continue.', 'Auth');
      return;
    }

    const errorCode = video.error?.code || 0;

    if ((errorCode === 3 || errorCode === 4) && currentMovie && !usingConvertedPlayback && !currentFallbackAttempted) {
      currentFallbackAttempted = true;
      const version = playbackVersion;

      // Check local cache before downloading/converting
      const cachedBlob = await getCachedConvertedVideo(currentMovie);
      if (version === playbackVersion && cachedBlob) {
        await openConvertedBlob(currentMovie, cachedBlob, version, true);
        return;
      }

      convertForBrowserPlayback(currentMovie, version);
      return;
    }

    const details = video.error?.message ? ` (${video.error.message})` : '';
    const message = errorCode === 2
      ? `Stream interrupted. Check Google Drive access and connection${details}.`
      : `Playback failed (media error ${errorCode})${details}.`;
    showLoading(true, message, 'Error');
    toast(message);
  });

  $('seek').addEventListener('input', () => {
    if (video.duration) video.currentTime = (Number($('seek').value) / 1000) * video.duration;
  });
  $('volume').addEventListener('input', () => {
    video.volume = Number($('volume').value);
    video.muted = video.volume === 0;
    updateMute();
  });
  $('mute').addEventListener('click', () => { video.muted = !video.muted; updateMute(); });
  function updateMute() { $('mute').textContent = video.muted || video.volume === 0 ? '🔇' : '🔊'; }
  $('speed').addEventListener('change', () => { video.playbackRate = Number($('speed').value); });
  $('aspectRatio').addEventListener('change', () => applyAspectRatio($('aspectRatio').value, true));
  applyAspectRatio(localStorage.getItem('cp_aspect_ratio') || 'original');
  $('cc').addEventListener('click', () => {
    const tracks = [...video.textTracks];
    if (!tracks.length) return toast('No subtitle file supplied for this movie.');
    const showing = tracks.some(track => track.mode === 'showing');
    tracks.forEach(track => { track.mode = showing ? 'disabled' : 'showing'; });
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
      try { await video.remote.prompt(); } catch (_) { toast('Casting could not start.'); }
    } else toast('Remote playback is not supported by this browser.');
  });
  $('favoriteBtn').addEventListener('click', () => toggleFavourite(currentMovie));
  $('backToMovies').addEventListener('click', () => setPage('movies'));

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
    driveConnected ? loadDriveFolder().catch(e => toast(describeError(e))) : signIn('select_account')
  );
  $('connectDrive').addEventListener('click', () => signIn('select_account'));
  $('switchGoogleAccount').addEventListener('click', () => signIn('select_account'));
  $('reconnectDrive').addEventListener('click', () => signIn(''));
  $('playerReconnectDrive')?.addEventListener('click', () => signIn(''));
  $('refreshDrive').addEventListener('click', () =>
    driveConnected ? loadDriveFolder().catch(e => toast(describeError(e))) : signIn('')
  );
  $('disconnectDrive').addEventListener('click', signOut);
  $('folderUp').addEventListener('click', () => goUpFolder().catch(e => toast(describeError(e))));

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
    if ($('globalSearch').value.trim() && !$('page-movies').classList.contains('active')) setPage('movies');
  });

  function renderManual() {
    const root = $('manualList');
    root.replaceChildren();
    manualMovies.forEach((movie, index) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;justify-content:space-between;gap:10px;align-items:center;padding:9px 0;border-top:1px solid #383838;font-size:12px';
      const title = document.createElement('span');
      title.textContent = movie.title;
      const remove = document.createElement('button');
      remove.className = 'cbtn';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => {
        manualMovies.splice(index, 1);
        writeJSON('cp_manual', manualMovies);
        driveConnected && currentFolder() ? loadDriveFolder() : loadManualOnly();
      });
      row.append(title, remove);
      root.appendChild(row);
    });
  }

  const clearButton = $('clearHistory');
  let holdTimer = null;
  let holdComplete = false;
  clearButton.addEventListener('pointerdown', () => {
    holdComplete = false;
    clearButton.classList.add('holding');
    holdTimer = setTimeout(() => {
      holdComplete = true;
      clearButton.classList.remove('holding');
      Object.keys(localStorage)
        .filter(key => key.startsWith('cp_pos_') || key === 'cp_history')
        .forEach(key => localStorage.removeItem(key));
      render();
      toast('Playback positions and history cleared.');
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
    if (!holdComplete) toast('Press and hold for 1.6 seconds to confirm.');
  });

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
    ['homeContinue', 'homeRecent', 'homeMovies', 'allMovies', 'continueGrid', 'recentGrid'].forEach(id => {
      const root = $(id);
      if (!root) return;
      root.replaceChildren();
      for (let i = 0; i < 4; i++) {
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
        card.style.transform = `perspective(650px) rotateX(${-x * 5}deg) rotateY(${y * 5}deg) translateY(-2px)`;
      });
      card.addEventListener('pointerleave', () => { card.style.transform = ''; });
    });
  }

  const motionToggle = $('motionToggle');
  motionToggle.checked = localStorage.getItem('cp_motion') !== 'off';
  function applyMotion() {
    document.body.classList.toggle('motion-off', !motionToggle.checked);
    localStorage.setItem('cp_motion', motionToggle.checked ? 'on' : 'off');
  }
  motionToggle.addEventListener('change', applyMotion);
  applyMotion();

  document.addEventListener('keydown', event => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (event.code === 'Space' && currentMovie) {
      event.preventDefault();
      video.paused ? video.play() : video.pause();
    }
    if (event.key === 'ArrowLeft' && currentMovie) video.currentTime = Math.max(0, video.currentTime - 10);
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

  configReady();
  renderFolderBrowser();
  loadManualOnly();
  restoreSession();
})();
