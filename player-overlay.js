/* ═══════════════════════════════════════════════════════════════════════
   CLOUDPLAYER — PLAYER OVERLAY CONTROLLER
   • Auto-hide controls after 4s of inactivity
   • Show on mouse move, touch, tap, key press
   • Language panel (reads video.audioTracks / #audioTrackSelect)
   • Settings panel, lock, brightness, PiP, back/exit
   Purely additive — does not modify app.js.
   ═══════════════════════════════════════════════════════════════════════ */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);

  const box     = $('videoBox');
  const overlay = $('playerOverlay');
  const video   = $('video');
  if (!box || !overlay || !video) return;

  const HIDE_DELAY = 4000;   // ← 4 seconds
  let hideTimer = null;

  /* ── 1. Auto-hide logic ─────────────────────────────────────────── */
  function isPaused() {
    // Stream player (canvas) exposes pause via aria/state on play button.
    // Fall back to native <video>.paused when <video> is visible.
    if (video.hidden) return false; // stream mode: assume playing unless told otherwise
    return video.paused;
  }

  function showOverlay() {
    box.classList.add('ov-active');
    clearTimeout(hideTimer);
    if (!isPaused()) {
      hideTimer = setTimeout(hideOverlay, HIDE_DELAY);
    }
  }

  function hideOverlay() {
    clearTimeout(hideTimer);
    // Do not hide while a panel is open
    const openPanel = overlay.querySelector('.ov-panel:not([hidden])');
    if (openPanel) return;
    box.classList.remove('ov-active');
  }

  /* Show on any interaction inside the video stage */
  ['mousemove', 'mousedown', 'touchstart', 'pointerdown', 'keydown'].forEach(ev => {
    box.addEventListener(ev, showOverlay, { passive: true });
  });

  /* Touch: first tap reveals controls, second tap on video toggles play */
  let lastTapAt = 0;
  box.addEventListener('touchstart', e => {
    const now = Date.now();
    if (!box.classList.contains('ov-active')) {
      showOverlay();
      lastTapAt = now;
      return;
    }
    if (now - lastTapAt < 320) {
      // double-tap → play/pause
      $('playPause')?.click();
      lastTapAt = 0;
    } else {
      lastTapAt = now;
    }
  }, { passive: true });

  /* Keep overlay visible while paused, hidden 4s after play */
  video.addEventListener('play',  () => { showOverlay(); });
  video.addEventListener('pause', () => {
    clearTimeout(hideTimer);
    box.classList.add('ov-active');
  });
  video.addEventListener('ended', () => {
    clearTimeout(hideTimer);
    box.classList.add('ov-active');
  });

  /* Stream player state sync via the play button icon (app.js updates it) */
  const playBtn = $('playPause');
  if (playBtn) {
    const mo = new MutationObserver(() => {
      const txt = (playBtn.textContent || '').trim();
      // app.js sets textContent to '▶' when paused, 'Ⅱ' when playing
      if (txt === '▶') {
        clearTimeout(hideTimer);
        box.classList.add('ov-active');
      } else {
        showOverlay();
      }
    });
    mo.observe(playBtn, { childList: true, characterData: true, subtree: true });
  }

  /* Show when entering the player page */
  const playerPage = $('page-player');
  if (playerPage) {
    const pageObserver = new MutationObserver(() => {
      if (playerPage.classList.contains('active')) {
        showOverlay();
      } else {
        clearTimeout(hideTimer);
        box.classList.remove('ov-active');
      }
    });
    pageObserver.observe(playerPage, { attributes: true, attributeFilter: ['class'] });
  }

  /* ── 2. Panels (Language / Settings) ────────────────────────────── */
  const langBtn     = $('ovLanguage');
  const langPanel   = $('ovLangPanel');
  const langList    = $('ovLangList');
  const langBadge   = $('ovLangBadge');
  const nativeSel   = $('audioTrackSelect');

  const settingsBtn   = $('ovSettings');
  const settingsPanel = $('ovSettingsPanel');

  function closePanels() {
    document.querySelectorAll('.ov-panel').forEach(p => { p.hidden = true; });
    document.querySelectorAll('.ov-round,.ov-icon').forEach(b => b.classList.remove('active'));
  }

  function togglePanel(panel, btn) {
    if (!panel) return;
    const wasOpen = !panel.hidden;
    closePanels();
    if (!wasOpen) {
      panel.hidden = false;
      btn?.classList.add('active');
      clearTimeout(hideTimer);      // keep overlay up while panel is open
    }
  }

  langBtn?.addEventListener('click', e => {
    e.stopPropagation();
    togglePanel(langPanel, langBtn);
    if (!langPanel.hidden) refreshLanguages();
  });
  $('ovLangClose')?.addEventListener('click', closePanels);

  settingsBtn?.addEventListener('click', e => {
    e.stopPropagation();
    togglePanel(settingsPanel, settingsBtn);
  });
  $('ovSettingsClose')?.addEventListener('click', closePanels);

  /* Close panels on outside click */
  document.addEventListener('click', e => {
    if (!e.target.closest('.ov-panel') &&
        !e.target.closest('.ov-round') &&
        !e.target.closest('.ov-icon')) {
      closePanels();
    }
  });

  /* ── 3. Language list ───────────────────────────────────────────── */
  function collectTracks() {
    const out = [];
    // 1) Native AudioTrackList (Safari / some Chromium)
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
    // 2) Fallback: options that app.js placed inside #audioTrackSelect
    if (!out.length && nativeSel && nativeSel.options.length) {
      Array.from(nativeSel.options).forEach((opt, i) => {
        const txt = (opt.textContent || '').trim();
        const m = txt.match(/\(([a-zA-Z]{2,3})\)/);
        const code = m ? m[1].toUpperCase() : (txt.slice(0, 2).toUpperCase() || '—');
        out.push({
          id: i,
          label: txt || ('Track ' + (i + 1)),
          code,
          enabled: i === nativeSel.selectedIndex
        });
      });
    }
    // 3) Single "Original" fallback so the panel isn't empty
    if (!out.length) {
      out.push({ id: 0, label: 'Original audio', code: 'OR', enabled: true });
    }
    return out;
  }

  function refreshLanguages() {
    if (!langList) return;
    const tracks = collectTracks();
    langList.innerHTML = '';
    tracks.forEach(t => {
      const btn = document.createElement('button');
      btn.className = 'ov-lang-item' + (t.enabled ? ' selected' : '');
      btn.type = 'button';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', t.enabled ? 'true' : 'false');
      btn.innerHTML = `<span>${t.label}</span><span class="lang-code">${t.code}</span>`;
      btn.addEventListener('click', () => selectLanguage(t.id));
      langList.appendChild(btn);
    });
    const active = tracks.find(t => t.enabled) || tracks[0];
    if (active && langBadge) langBadge.textContent = active.code;
  }

  function selectLanguage(id) {
    // Native audioTracks
    if (video.audioTracks && video.audioTracks.length > id) {
      for (let i = 0; i < video.audioTracks.length; i++) {
        video.audioTracks[i].enabled = (i === id);
      }
    }
    // Sync hidden select that app.js listens to (drives Streaming Engine switch)
    if (nativeSel && nativeSel.options.length > id) {
      nativeSel.selectedIndex = id;
      nativeSel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    refreshLanguages();
    showOverlay();
  }

  nativeSel?.addEventListener('change', () => refreshLanguages());
  video.addEventListener('loadedmetadata', () => {
    refreshLanguages();
  });

  /* ── 4. Top-bar / rail buttons ──────────────────────────────────── */
  $('ovBack')?.addEventListener('click', () => $('backToMovies')?.click());
  $('ovExit')?.addEventListener('click', () => $('backToMovies')?.click());
  $('ovRewind')?.addEventListener('click', () => $('back10')?.click());
  $('ovCC')?.addEventListener('click', () => $('cc')?.click());
  $('ovVolume')?.addEventListener('click', e => {
    e.stopPropagation();
    closePanels();
    settingsPanel.hidden = false;
    settingsBtn?.classList.add('active');
  });
  $('ovAutoplay')?.addEventListener('click', e => {
    e.stopPropagation();
    closePanels();
    settingsPanel.hidden = false;
    settingsBtn?.classList.add('active');
  });
  $('ovBrightness')?.addEventListener('click', e => {
    e.stopPropagation();
    closePanels();
    settingsPanel.hidden = false;
    settingsBtn?.classList.add('active');
  });

  /* Lock */
  $('ovLock')?.addEventListener('click', () => {
    box.classList.toggle('ov-locked');
    showOverlay();
  });

  /* Brightness */
  const brightRange = $('ovBrightnessRange');
  brightRange?.addEventListener('input', () => {
    const val = brightRange.value;
    video.style.filter = `brightness(${val})`;
    const c = $('streamCanvas');
    if (c) c.style.filter = `brightness(${val})`;
  });

  /* Picture-in-Picture */
  $('ovPip')?.addEventListener('click', async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch (err) {
      console.warn('PiP unavailable', err);
    }
  });

  /* ── 5. Kick off ────────────────────────────────────────────────── */
  refreshLanguages();

  // Expose for debugging / app.js integration if needed
  window.CloudPlayerOverlay = { showOverlay, hideOverlay, refreshLanguages, selectLanguage };

  /* ── 6. Pre-play detail sheet ──────────────────────────────────── */
  const sheet      = $('detailSheet');
  const sheetArt   = $('detailArt');
  const sheetTitle = $('detailTitle');
  const sheetMeta  = $('detailMeta');
  const sheetPlay  = $('detailPlay');
  const sheetResume= $('detailResume');
  const sheetFav   = $('detailFav');

  let pendingMovie = null;

  function fmtBytes(n){
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n/1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n/1048576).toFixed(1) + ' MB';
    return (n/1073741824).toFixed(2) + ' GB';
  }
  function fmtTime(s){
    s = Math.floor(Number(s) || 0);
    const h = Math.floor(s/3600), m = Math.floor((s%3600)/60), r = s%60;
    return h ? `${h}:${String(m).padStart(2,'0')}:${String(r).padStart(2,'0')}`
             : `${m}:${String(r).padStart(2,'0')}`;
  }

  function openDetail(movie){
    if (!movie || !sheet) return;
    pendingMovie = movie;

    sheetTitle.textContent = movie.title || 'Untitled';

    const ext = (movie.name || movie.url || '').split('.').pop().toUpperCase();
    const parts = [];
    if (movie.source) parts.push(movie.source);
    if (ext && ext.length <= 4) parts.push(ext);
    if (movie.size) parts.push(fmtBytes(movie.size));
    sheetMeta.textContent = parts.join(' • ');

    if (movie.thumbnail){
      sheetArt.style.backgroundImage = `url("${movie.thumbnail}")`;
      sheetArt.classList.add('has-art');
    } else {
      sheetArt.style.backgroundImage = '';
      sheetArt.classList.remove('has-art');
    }

    // Resume button if a saved position exists
    const saved = Number(localStorage.getItem(
      'cp_pos_' + encodeURIComponent(movie.driveId ? `drive:${movie.driveId}` : `url:${movie.url}`)
    ) || 0);
    if (saved > 5){
      sheetResume.hidden = false;
      sheetResume.textContent = `▶ Resume at ${fmtTime(saved)}`;
    } else {
      sheetResume.hidden = true;
    }

    // Favourite state
    const favKeys = JSON.parse(localStorage.getItem('cp_favourites') || '[]');
    const key = movie.driveId ? `drive:${movie.driveId}` : `url:${movie.url}`;
    const isFav = favKeys.includes(key) || (movie.url && favKeys.includes(movie.url));
    sheetFav.textContent = isFav ? '♥ Favourited' : '♡ Favourite';
    sheetFav.classList.toggle('fav', isFav);

    sheet.hidden = false;
    showOverlay();
  }

  function closeDetail(){
    if (!sheet) return;
    sheet.hidden = true;
    pendingMovie = null;
  }

  $('detailClose')?.addEventListener('click', closeDetail);
  $('detailBackdrop')?.addEventListener('click', closeDetail);

  sheetPlay?.addEventListener('click', () => {
    if (!pendingMovie) return;
    const m = pendingMovie;
    closeDetail();
    // Delegate to app.js's existing play path
    if (window.playMovie) window.playMovie(m);
    else {
      // Fallback: simulate a card click via the same route app.js uses.
      // If app.js exposes playMovie globally this branch never runs.
      document.dispatchEvent(new CustomEvent('cp:play', { detail: m }));
    }
  });

  sheetResume?.addEventListener('click', () => {
    if (!pendingMovie) return;
    const m = pendingMovie;
    closeDetail();
    if (window.playMovie) window.playMovie(m);
    else document.dispatchEvent(new CustomEvent('cp:play', { detail: m }));
  });

  sheetFav?.addEventListener('click', () => {
    if (!pendingMovie) return;
    const m = pendingMovie;
    const key = m.driveId ? `drive:${m.driveId}` : `url:${m.url}`;
    let favs = JSON.parse(localStorage.getItem('cp_favourites') || '[]');
    const exists = favs.includes(key) || (m.url && favs.includes(m.url));
    if (exists){
      favs = favs.filter(v => v !== key && v !== m.url);
      sheetFav.textContent = '♡ Favourite';
      sheetFav.classList.remove('fav');
    } else {
      favs.push(key);
      sheetFav.textContent = '♥ Favourited';
      sheetFav.classList.add('fav');
    }
    localStorage.setItem('cp_favourites', JSON.stringify(favs));
    // Let app.js re-render the grids if it listens
    document.dispatchEvent(new CustomEvent('cp:favourites-changed'));
  });

  // ESC closes the sheet
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && sheet && !sheet.hidden) closeDetail();
  });

  /* Intercept clicks on movie cards to open the sheet first */
  document.addEventListener('click', e => {
    const card = e.target.closest('.movie-card');
    if (!card) return;
    // Only intercept when the card carries a movie reference.
    // app.js stores the movie on the element via its own closure, so we
    // rely on a data attribute we add in app.js (see below) or on the
    // title text to look it up in the current list.
    const title = card.querySelector('h3')?.textContent || '';
    const movie = window.__cpFindMovie?.(title);
    if (movie){
      e.stopPropagation();
      e.preventDefault();
      openDetail(movie);
    }
  }, true);
   })();
