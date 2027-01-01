/* CloudPlayer — GitHub Pages static edition.
   Phone-friendly tap-and-play version.
   No backend, no server proxy.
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

  // FFmpeg 0.12.x UMD loader + ESM core (the ESM core is required).
  const FFMPEG_VERSION = '0.12.10';
  const FFMPEG_PACKAGE_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/umd`;
  const FFMPEG_CORE_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${FFMPEG_VERSION}/dist/esm`;

  // Mobile safety limits. Big conversions on phones are slow and crash-prone.
  const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const MAX_AUTO_CONVERT_MB = IS_MOBILE ? 250 : 900;
  const MAX_HARD_CONVERT_MB = IS_MOBILE ? 500 : 1800;

  let ffmpegInstance = null;
  let ffmpegLoadPromise = null;
  let ffmpegResourceUrls = [];
  let ffmpegLogTail = [];
  let compatibilityBusy = false;
  let currentFallbackAttempted = false;
  let usingConvertedPlayback = false;
  let activeConvertedUrl = '';
  let playbackVersion = 0;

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
    } catch (_) {}
    return String(error);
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
      ? Math.min(100, (getPosition(movie) / movie.duration) * 100)
      : 0;

    card.innerHTML = `<div class="poster"><span class="poster-mark">▶</span>${
      percent > 0 ? `<div class="resume-bar" style="width:${percent}%"></div>` : ''
    }</div><h3></h3><p></p>`;

    card.querySelector('h3').textContent = movie.title;
    card.querySelector('p').textContent =
      `${movie.source || 'Movie'}${isFavourite(movie) ? '  ♥' : ''}`;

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
    fillGrid(
      'favouritesGrid',
      movies.filter(isFavourite),
      'Tap the heart while playing a movie to add it to Favourites.'
    );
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
    const allowed =
      Array.isArray(CONFIG.ALLOWED_EMAILS) &&
      CONFIG.ALLOWED_EMAILS.some(value => {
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
      ? 'Connect Google Drive. MP4 (H.264/AAC) and many WebM/MOV files play directly on phones without conversion. MKV/MOV files are first losslessly remuxed to MP4 when possible. Full browser conversion is used only as a last resort.'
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
        showLoading(true, `Preparing video… ${percent}%`);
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
    showLoading(true, 'Downloading video from Google Drive…');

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
      } catch (_) {}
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

    if (blob.size > MAX_HARD_CONVERT_MB * 1024 * 1024) {
      throw new Error(
        `This file is larger than ${MAX_HARD_CONVERT_MB} MB. Browser conversion may exceed memory limits on this device.`
      );
    }

    if (
      sizeMiB > MAX_AUTO_CONVERT_MB &&
      !window.confirm(
        `This video is ${Math.round(sizeMiB)} MB. Browser conversion can be slow and use substantial memory. Continue?`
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

  async function remuxOrConvert(movie, requestedVersion) {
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

      try {
        await engine.mount('WORKERFS', { files: [inputFile] }, '/input');
        mounted = true;
      } catch (mountError) {
        console.warn('WORKERFS mount unavailable; using memory copy:', mountError);
        await engine.writeFile(inputPath, new Uint8Array(await inputFile.arrayBuffer()));
      }

      showLoading(true, 'Trying fast remux…');

      // 1) Fast path: lossless remux to MP4 (no re-encode).
      let exitCode = await engine.exec([
        '-hide_banner', '-y', '-i', inputPath,
        '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
        '-c', 'copy',
        '-movflags', '+faststart', '-f', 'mp4', outputPath
      ]);

      if (exitCode !== 0) {
        ffmpegLogTail = [];
        showLoading(true, 'Remux not possible. Converting to H.264/AAC…');

        // 2) Fallback: full conversion.
        exitCode = await engine.exec([
          '-hide_banner', '-y', '-i', inputPath,
          '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
          '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k',
          '-movflags', '+faststart', '-f', 'mp4', outputPath
        ]);
      }

      if (requestedVersion !== playbackVersion) return;

      if (exitCode !== 0) {
        const detail = ffmpegLogTail.slice(-4).join(' | ');
        throw new Error(`FFmpeg could not prepare this file. ${detail}`);
      }

      showLoading(true, 'Finishing video…');

      const output = await engine.readFile(outputPath);
      if (!output || !output.byteLength) {
        throw new Error('FFmpeg produced an empty video.');
      }

      const outputBytes = output.buffer.slice(
        output.byteOffset,
        output.byteOffset + output.byteLength
      );
      const convertedBlob = new Blob([outputBytes], { type: 'video/mp4' });

      if (activeConvertedUrl) URL.revokeObjectURL(activeConvertedUrl);
      activeConvertedUrl = URL.createObjectURL(convertedBlob);
      usingConvertedPlayback = true;

      video.pause();

      video.addEventListener(
        'loadedmetadata',
        () => {
          if (requestedVersion !== playbackVersion) return;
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

      showLoading(true, 'Opening video…');

      try {
        await video.play();
      } catch (_) {
        showLoading(false);
        toast('Video ready. Press Play to start.');
      }
    } catch (error) {
      if (requestedVersion === playbackVersion) {
        usingConvertedPlayback = false;
        const message = describeError(error);
        console.error('CloudPlayer compatibility step failed:', error, ffmpegLogTail);
        showLoading(true, `Could not play this video: ${message}`);
        toast(`Playback compatibility failed: ${message}`);
      }
    } finally {
      if (engine) {
        try { await engine.deleteFile(outputPath); } catch (_) {}

        if (mounted) {
          try { await engine.unmount('/input'); } catch (_) {}
        } else if (inputPath) {
          try { await engine.deleteFile(inputPath); } catch (_) {}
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
      throw new Error(
        'This browser does not support Service Workers. Use a current browser over HTTPS.'
      );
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
      } catch (_) {}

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
      } catch (_) {}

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
          'nextPageToken,files(id,name,mimeType,modifiedTime,size,parents,driveId,shortcutDetails
