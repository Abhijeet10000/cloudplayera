/* CloudPlayer — GitHub Pages static edition. No backend functions, no server proxy. */
(() => {
  'use strict';

  const CONFIG = window.CONFIG || {};
  const $ = id => document.getElementById(id);
  const VIDEO_EXTENSIONS = new Set(['mp4', 'mkv', 'webm', 'mov', 'm4v']);
  const SUBTITLE_EXTENSIONS = new Set(['vtt']);
  const DRIVE_SCOPE = [
    'openid',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/drive.readonly'
  ].join(' ');
  const video = $('video');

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
  if (folderId && !folderStack.length) folderStack = [{ id: folderId, name: 'Movies' }];

  function readJSON(key, fallback) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || 'null');
      return value == null ? fallback : value;
    } catch (_) { return fallback; }
  }

  function writeJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch (_) { toast('Browser storage is full. Some settings could not be saved.'); }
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
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }

  function movieKey(movie) {
    return movie.driveId ? `drive:${movie.driveId}` : `url:${movie.url}`;
  }
  function positionKey(movie) { return `cp_pos_${encodeURIComponent(movieKey(movie))}`; }
  function getPosition(movie) {
    const current = localStorage.getItem(positionKey(movie));
    if (current != null) return Number(current || 0);
    // Preserve legacy direct-link resume points from the previous CloudPlayer build.
    if (movie.url) return Number(localStorage.getItem(`cp_pos_${encodeURIComponent(movie.url)}`) || 0);
    return 0;
  }
  function savePosition() {
    if (!currentMovie || !Number.isFinite(video.currentTime)) return;
    if (video.ended || video.currentTime < 3) localStorage.removeItem(positionKey(currentMovie));
    else localStorage.setItem(positionKey(currentMovie), String(video.currentTime));
  }

  function getHistory() { return readJSON('cp_history', []); }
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
    if (isFavourite(movie)) favourites = favourites.filter(value => value !== key && value !== movie.url);
    else favourites.push(key);
    writeJSON('cp_favourites', favourites);
    updateHeart();
    render();
  }

  function setPage(name) {
    document.querySelectorAll('.page').forEach(page => page.classList.toggle('active', page.id === `page-${name}`));
    document.querySelectorAll('#nav button').forEach(button => button.classList.toggle('active', button.dataset.page === name));
    const titles = { home: 'Home', movies: 'Movies', continue: 'Continue Watching', recent: 'Recently Added', favourites: 'Favourites', history: 'Playback History', settings: 'Settings', player: 'Now Playing' };
    $('topTitle').textContent = titles[name] || name;
    $('sidebar').classList.remove('open');
    $('backdrop').classList.remove('show');
    requestAnimationFrame(moveNavPill);
    if (name === 'player' && !currentMovie) toast('Choose a movie from your library first.');
  }

  function movieCard(movie) {
    const card = document.createElement('article');
    card.className = 'movie-card';
    const percent = movie.duration ? Math.min(100, getPosition(movie) / movie.duration * 100) : 0;
    card.innerHTML = `<div class="poster"><span class="poster-mark">▶</span>${percent > 0 ? `<div class="resume-bar" style="width:${percent}%"></div>` : ''}</div><h3></h3><p></p>`;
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
    return movies.filter(movie => getPosition(movie) > 0)
      .sort((a, b) => (history.find(item => item.key === movieKey(b))?.last || 0) - (history.find(item => item.key === movieKey(a))?.last || 0));
  }

  function historyMovies() {
    const byKey = new Map(movies.map(movie => [movieKey(movie), movie]));
    return getHistory().map(item => byKey.get(item.key) || movies.find(movie => movie.url === item.url))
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
    fillGrid('allMovies', list, 'No matching movies. Try another search or choose a different Drive folder.');
    requestAnimationFrame(attachTilt);
  }

  function showLoading(show, message = 'Loading video…') {
    $('loadingText').textContent = message;
    $('videoLoading').style.display = show ? 'grid' : 'none';
  }

  function setDriveStatus(message, connected = driveConnected) {
    $('driveAccountStatus').textContent = message;
    $('cloudStatus').textContent = connected ? '● Drive connected' : '● Drive not connected';
    $('reconnectBanner').classList.toggle('show', !connected && message.toLowerCase().includes('expired'));
    $('playerReconnectBanner')?.classList.toggle('show', !connected && message.toLowerCase().includes('expired'));
  }

  function configReady() {
    const allowed = Array.isArray(CONFIG.ALLOWED_EMAILS) && CONFIG.ALLOWED_EMAILS.some(value => String(value).includes('@') && !String(value).toUpperCase().startsWith('YOUR_'));
    const ok = Boolean(CONFIG.CLIENT_ID && !CONFIG.CLIENT_ID.startsWith('YOUR_') && CONFIG.API_KEY && !CONFIG.API_KEY.startsWith('YOUR_') && /^\d+$/.test(String(CONFIG.PROJECT_NUMBER || '')) && allowed);
    $('driveConfigStatus').textContent = ok ? 'Configuration ready' : 'Complete config.js';
    $('driveConfigStatus').style.color = ok ? '#8bd6a1' : '#ffb36b';
    if (!ok) $('driveHelp').textContent = 'Before signing in, add your OAuth Client ID, Picker API key, Cloud project number and authorised Gmail addresses in config.js. Never add an OAuth Client Secret.';
    return ok;
  }

  async function loadExternalScript(src, predicate, datasetKey) {
    if (predicate()) return;
    await new Promise((resolve, reject) => {
      let script = document.querySelector(`script[${datasetKey}]`);
      if (!script) {
        script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.defer = true;
        script.setAttribute(datasetKey, 'true');
        script.onload = resolve;
        script.onerror = () => reject(new Error('A required Google library could not be loaded.'));
        document.head.appendChild(script);
      } else {
        script.addEventListener('load', resolve, { once: true });
        script.addEventListener('error', () => reject(new Error('A required Google library could not be loaded.')), { once: true });
      }
    });
    if (!predicate()) throw new Error('The Google library did not initialise. Check your connection and browser settings.');
  }

  async function ensureIdentity() {
    await loadExternalScript('https://accounts.google.com/gsi/client', () => Boolean(window.google?.accounts?.oauth2), 'data-cloudplayer-gis');
  }

  async function ensurePicker() {
    await loadExternalScript('https://apis.google.com/js/api.js', () => Boolean(window.gapi?.load), 'data-cloudplayer-gapi');
    await new Promise((resolve, reject) => {
      window.gapi.load('picker', {
        callback: resolve,
        onerror: () => reject(new Error('Google Picker failed to load.')),
        timeout: 15000,
        ontimeout: () => reject(new Error('Google Picker timed out. Please try again.'))
      });
    });
    if (!window.google?.picker?.PickerBuilder) throw new Error('Google Picker is unavailable.');
  }

  async function setupServiceWorker() {
    if (!('serviceWorker' in navigator)) throw new Error('This browser does not support Service Workers. Use a current browser over HTTPS.');
    const swURL = new URL('./sw.js', document.baseURI);
    const scopeURL = new URL('./', document.baseURI);
    serviceWorkerRegistration = await navigator.serviceWorker.register(swURL.href, { scope: scopeURL.pathname, updateViaCache: 'none' });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3500);
        navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
    if (!navigator.serviceWorker.controller) throw new Error('CloudPlayer streaming is not active yet. Refresh this page once, then sign in again.');
    sendTokenToWorker();
  }

  function sendTokenToWorker() {
    const worker = navigator.serviceWorker?.controller || serviceWorkerRegistration?.active;
    if (worker && token && tokenExpiry > Date.now()) worker.postMessage({ type: 'CP_SET_TOKEN', token, expiresAt: tokenExpiry });
  }
  function clearWorkerToken() {
    const worker = navigator.serviceWorker?.controller || serviceWorkerRegistration?.active;
    worker?.postMessage({ type: 'CP_CLEAR_TOKEN' });
  }

  navigator.serviceWorker?.addEventListener('message', event => {
    const data = event.data || {};
    if (data.type === 'CP_GET_TOKEN') {
      const port = event.ports?.[0];
      if (port) port.postMessage(token && tokenExpiry > Date.now() + 10000 ? { accessToken: token, expiresAt: tokenExpiry } : null);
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
    if (!response.ok) throw new Error('Google could not verify the signed-in account. Please try again.');
    const user = await response.json();
    const email = String(user.email || '').trim().toLowerCase();
    const allowed = (CONFIG.ALLOWED_EMAILS || []).map(value => String(value).trim().toLowerCase());
    if (!user.email_verified || !allowed.includes(email)) {
      try { google.accounts.oauth2.revoke(accessToken, () => {}); } catch (_) { /* Best effort revoke. */ }
      clearSession();
      $('driveAccountStatus').textContent = 'Unauthorised account. Sign in with an authorised Gmail address.';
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
    } catch (_) { /* In-memory session still works if storage is disabled. */ }
  }

  function clearSession() {
    token = '';
    tokenExpiry = 0;
    accountEmail = '';
    driveConnected = false;
    ['cp_access_token', 'cp_token_expiry', 'cp_account_email'].forEach(key => sessionStorage.removeItem(key));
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
            reject(new Error(response.error_description || response.error || 'Google sign-in was cancelled.'));
            return;
          }
          resolve(response);
        },
        error_callback: error => reject(new Error(error?.message || 'Google sign-in could not start.'))
      });
      tokenClient.requestAccessToken({ prompt: promptValue });
    });
  }

  async function signIn(promptValue = 'select_account') {
    if (!configReady()) { toast('Complete config.js before connecting Google Drive.'); return false; }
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
      if (error.message.includes('Unauthorised account')) {
        driveConnected = false;
        $('unauthorisedScreen').hidden = false;
        setDriveStatus('Unauthorised account. Access denied.', false);
      } else {
        setDriveStatus(error.message, false);
      }
      toast(error.message || 'Google sign-in failed.');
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
      try { const body = await response.json(); detail = body.error?.message || body.error || ''; } catch (_) { /* No JSON body. */ }
      throw new Error(detail || `Google Drive API returned ${response.status}. Check folder access and API configuration.`);
    }
    return response.json();
  }

  async function openFolderPicker() {
    requireToken();
    await ensurePicker();
    return new Promise((resolve, reject) => {
      try {
        const view = new google.picker.DocsView(google.picker.ViewId.FOLDERS);
        view.setIncludeFolders(true);
        view.setSelectFolderEnabled(true);
        if (typeof view.setEnableDrives === 'function') view.setEnableDrives(true);
        view.setMode(google.picker.DocsViewMode.LIST);
        const builder = new google.picker.PickerBuilder()
          .addView(view)
          .setOAuthToken(token)
          .setDeveloperKey(CONFIG.API_KEY)
          .setAppId(String(CONFIG.PROJECT_NUMBER))
          .setOrigin(window.location.origin)
          .setTitle('Choose your CloudPlayer Movies folder')
          .setCallback(data => {
            const action = data[google.picker.Response.ACTION];
            if (action === google.picker.Action.CANCEL) { resolve(null); return; }
            if (action !== google.picker.Action.PICKED) return;
            const docs = data[google.picker.Response.DOCUMENTS] || [];
            const folder = docs[0];
            if (!folder) { resolve(null); return; }
            resolve({ id: folder[google.picker.Document.ID], name: folder[google.picker.Document.NAME] || 'Movies' });
          });
        if (google.picker.Feature?.NAV_HIDDEN) builder.enableFeature(google.picker.Feature.NAV_HIDDEN);
        builder.build().setVisible(true);
      } catch (error) { reject(error); }
    });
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
    } catch (error) { toast(error.message); }
  }

  function currentFolder() { return folderStack[folderStack.length - 1] || (folderId ? { id: folderId, name: 'Movies' } : null); }

  async function listFolder(folder) {
    const allFiles = [];
    let pageToken = '';
    do {
      const params = new URLSearchParams({
        q: `'${folder.id.replace(/'/g, "\\'")}' in parents and trashed = false`,
        pageSize: '1000',
        orderBy: 'folder,name',
        fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,size,parents,capabilities(canDownload))',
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

  function fileExtension(name) { return String(name || '').split('.').pop().toLowerCase(); }
  function baseName(name) { return String(name || '').replace(/\.[^.]+$/, '').trim().toLowerCase(); }

  function renderFolderBrowser() {
    const current = currentFolder();
    const names = folderStack.map(item => item.name || 'Folder');
    $('folderCrumb').textContent = current ? `Drive / ${names.join(' / ')}` : 'Choose a Google Drive folder in Settings';
    $('selectedFolderLabel').textContent = current ? `Movies folder: ${names[0]}${names.length > 1 ? ` / ${names.slice(1).join(' / ')}` : ''}` : 'No Movies folder selected';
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

  async function loadDriveFolder() {
    if (!driveConnected) return;
    requireToken();
    const folder = currentFolder();
    if (!folder) {
      $('folderCrumb').textContent = 'Choose a Google Drive folder in Settings';
      return;
    }
    // Resolve the displayed folder name from Drive metadata (the configured ID may have no saved label).
    if (!folder.name || folder.name === 'Movies') {
      try {
        const metadata = await driveApi(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folder.id)}?fields=id,name,mimeType`);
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
      childFolders = raw.filter(file => file.mimeType === 'application/vnd.google-apps.folder')
        .map(file => ({ id: file.id, name: file.name })).sort((a, b) => a.name.localeCompare(b.name));
      const videos = raw.filter(file => file.mimeType?.startsWith('video/') || VIDEO_EXTENSIONS.has(fileExtension(file.name)));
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
      console.error('Drive folder loading failed:', error);
      renderFolderBrowser();
      movies = manualMovies.map(movie => ({ ...movie, source: 'Manual' }));
      render();
      $('cloudStatus').textContent = '● Drive load failed';
      toast(error.message || 'Could not list this Drive folder.');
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
      try { google.accounts.oauth2.revoke(oldToken, () => {}); } catch (_) { /* Best effort. */ }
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
      setDriveStatus(error.message || 'Session expired. Reconnect Google Drive.', false);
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
    $('videoBox').style.aspectRatio = chosen === 'original' && video.videoWidth && video.videoHeight
      ? `${video.videoWidth} / ${video.videoHeight}` : (settings.ratio || '16 / 9');
    video.style.objectFit = settings.fit;
    $('aspectRatio').value = chosen;
    localStorage.setItem('cp_aspect_ratio', chosen);
    if (notify) toast(chosen === 'original' ? 'Original movie aspect ratio' : chosen === 'stretch' ? 'Video stretched to fill the frame' : `${settings.label} framing applied`);
  }

  async function playMovie(movie) {
    if (!movie?.url) return;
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
      track.addEventListener('load', () => { track.track.mode = 'showing'; $('cc').classList.add('selected'); });
    } else $('cc').classList.remove('selected');
    video.src = movie.url;
    video.load();
    video.addEventListener('loadedmetadata', () => {
      applyAspectRatio($('aspectRatio').value, false);
      const saved = getPosition(movie);
      if (saved > 0 && saved < video.duration - 5) {
        video.currentTime = saved;
        toast(`Resumed at ${fmt(saved)}`);
      }
      $('duration').textContent = fmt(video.duration);
      showLoading(false);
    }, { once: true });
    try { await video.play(); } catch (_) { toast('Press Play to start this video.'); }
    render();
  }

  async function reloadCurrentMovie() {
    if (!currentMovie?.driveId) return;
    const saved = Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : getPosition(currentMovie);
    const movie = currentMovie;
    video.pause();
    video.src = movie.url;
    video.load();
    video.addEventListener('loadedmetadata', async () => {
      if (saved > 0 && saved < video.duration - 2) video.currentTime = saved;
      showLoading(false);
      try { await video.play(); } catch (_) { toast('Session refreshed. Press Play to resume.'); }
    }, { once: true });
    showLoading(true, 'Reconnecting to Google Drive…');
  }

  function updateHeart() {
    const active = currentMovie && isFavourite(currentMovie);
    $('favoriteBtn').classList.toggle('fav', Boolean(active));
    $('favoriteBtn').textContent = active ? '♥' : '♡';
    $('favoriteBtn').title = active ? 'Remove from favourites' : 'Add to favourites';
  }

  // Player controls and keyboard shortcuts.
  $('playPause').addEventListener('click', () => {
    if (!currentMovie) return toast('Choose a movie first.');
    if (video.paused) video.play().catch(() => toast('Playback could not start.'));
    else video.pause();
  });
  video.addEventListener('play', () => $('playPause').textContent = 'Ⅱ');
  video.addEventListener('pause', () => $('playPause').textContent = '▶');
  $('back10').addEventListener('click', () => { video.currentTime = Math.max(0, video.currentTime - 10); });
  $('forward10').addEventListener('click', () => { if (Number.isFinite(video.duration)) video.currentTime = Math.min(video.duration, video.currentTime + 10); });
  video.addEventListener('timeupdate', () => {
    if (video.duration) {
      $('seek').value = String(Math.round(video.currentTime / video.duration * 1000));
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
    const message = video.error?.code === 4 ? 'This video format or codec is not supported by this browser.' : 'Playback failed. Check the file permissions and your connection.';
    showLoading(true, message);
    toast(message);
  });
  $('seek').addEventListener('input', () => { if (video.duration) video.currentTime = Number($('seek').value) / 1000 * video.duration; });
  $('volume').addEventListener('input', () => { video.volume = Number($('volume').value); video.muted = video.volume === 0; updateMute(); });
  $('mute').addEventListener('click', () => { video.muted = !video.muted; updateMute(); });
  function updateMute() { $('mute').textContent = video.muted || video.volume === 0 ? '🔇' : '🔊'; }
  $('speed').addEventListener('change', () => { video.playbackRate = Number($('speed').value); toast(`Playback speed ${$('speed').value}x`); });
  $('aspectRatio').addEventListener('change', () => applyAspectRatio($('aspectRatio').value, true));
  applyAspectRatio(localStorage.getItem('cp_aspect_ratio') || 'original');
  $('cc').addEventListener('click', () => {
    const tracks = [...video.textTracks];
    if (!tracks.length) return toast('No subtitle file supplied for this movie.');
    const showing = tracks.some(track => track.mode === 'showing');
    tracks.forEach(track => track.mode = showing ? 'disabled' : 'showing');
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
      try { await video.remote.prompt(); toast('Opening available playback devices…'); }
      catch (error) { toast(error.name === 'NotFoundError' ? 'No compatible cast device found.' : 'Casting could not start in this browser.'); }
    } else if (video.webkitShowPlaybackTargetPicker) video.webkitShowPlaybackTargetPicker();
    else toast('Remote playback is not supported by this browser.');
  });
  $('favoriteBtn').addEventListener('click', () => toggleFavourite(currentMovie));
  $('backToMovies').addEventListener('click', () => setPage('movies'));

  // Navigation, search, folder browsing and settings controls.
  $('nav').addEventListener('click', event => {
    const button = event.target.closest('button[data-page]');
    if (button) setPage(button.dataset.page);
  });
  document.querySelectorAll('[data-goto]').forEach(button => button.addEventListener('click', () => setPage(button.dataset.goto)));
  $('heroPlay').addEventListener('click', () => setPage('movies'));
  $('movieSearch').addEventListener('input', renderAll);
  $('sortMovies').addEventListener('change', renderAll);
  $('menuBtn').addEventListener('click', () => { $('sidebar').classList.toggle('open'); $('backdrop').classList.toggle('show'); });
  $('backdrop').addEventListener('click', () => { $('sidebar').classList.remove('open'); $('backdrop').classList.remove('show'); });
  $('refreshBtn').addEventListener('click', () => driveConnected ? loadDriveFolder().catch(error => toast(error.message)) : signIn('select_account'));
  $('connectDrive').addEventListener('click', () => signIn('select_account'));
  $('switchGoogleAccount').addEventListener('click', () => signIn('select_account'));
  $('reconnectDrive').addEventListener('click', () => signIn(''));
  $('playerReconnectDrive')?.addEventListener('click', () => signIn(''));
  $('selectFolder').addEventListener('click', chooseFolder);
  $('refreshDrive').addEventListener('click', () => driveConnected ? loadDriveFolder().catch(error => toast(error.message)) : signIn(''));
  $('disconnectDrive').addEventListener('click', signOut);
  $('folderUp').addEventListener('click', () => goUpFolder().catch(error => toast(error.message)));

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

  $('addManual').addEventListener('click', () => {
    const title = $('manualTitle').value.trim();
    const url = $('manualUrl').value.trim();
    const subtitle = $('manualVtt').value.trim();
    if (!title || !/^https?:\/\//i.test(url)) return toast('Enter a title and valid direct video URL.');
    manualMovies.push({ id: `manual-${crypto.randomUUID?.() || Date.now()}`, title, url, subtitle: subtitle || null, created: Date.now(), source: 'Manual' });
    writeJSON('cp_manual', manualMovies);
    $('manualTitle').value = $('manualUrl').value = $('manualVtt').value = '';
    if (driveConnected && currentFolder()) loadDriveFolder(); else loadManualOnly();
    toast('Movie added.');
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
        if (driveConnected && currentFolder()) loadDriveFolder(); else loadManualOnly();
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
      Object.keys(localStorage).filter(key => key.startsWith('cp_pos_') || key === 'cp_history').forEach(key => localStorage.removeItem(key));
      render();
      toast('Playback positions and history cleared.');
      setTimeout(() => clearButton.classList.remove('progressing'), 650);
    }, 1600);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(type => clearButton.addEventListener(type, () => {
    clearTimeout(holdTimer);
    clearButton.classList.remove('holding');
  }));
  clearButton.addEventListener('click', event => {
    event.preventDefault();
    if (!holdComplete) toast('Press and hold for 1.6 seconds to confirm.');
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
    ['homeContinue', 'homeRecent', 'homeMovies', 'allMovies', 'continueGrid', 'recentGrid'].forEach(id => {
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
        card.style.transform = `perspective(650px) rotateX(${-x * 5}deg) rotateY(${y * 5}deg) translateY(-2px)`;
      });
      card.addEventListener('pointerleave', () => card.style.transform = '');
    });
  }
  function addButtonMotion(button) {
    button.addEventListener('pointermove', event => {
      if (document.body.classList.contains('motion-off')) return;
      const rect = button.getBoundingClientRect();
      button.style.transform = `translate(${(event.clientX - rect.left - rect.width / 2) * .08}px, ${(event.clientY - rect.top - rect.height / 2) * .10}px)`;
    });
    button.addEventListener('pointerleave', () => button.style.transform = '');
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
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (event.code === 'Space' && currentMovie) { event.preventDefault(); video.paused ? video.play() : video.pause(); }
    if (event.key === 'ArrowLeft' && currentMovie) video.currentTime = Math.max(0, video.currentTime - 10);
    if (event.key === 'ArrowRight' && currentMovie && Number.isFinite(video.duration)) video.currentTime = Math.min(video.duration, video.currentTime + 10);
    if (event.key.toLowerCase() === 'f' && currentMovie) $('fullscreen').click();
    if (event.key.toLowerCase() === 'm' && currentMovie) $('mute').click();
  });
  window.addEventListener('beforeunload', savePosition);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') savePosition(); });

  // Initial state and configuration status.
  configReady();
  renderFolderBrowser();
  loadManualOnly();
  restoreSession();
})();
