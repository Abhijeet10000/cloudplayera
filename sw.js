/*
 * CloudPlayer GitHub Pages Service Worker (v2.0.0)
 * ---------------------------------------------------------------------------
 * Browser-side streaming bridge only: no server, no video proxy, no movie cache.
 * Each page client has its own token slot so two signed-in tabs cannot overwrite
 * one another's Google account session.
 *
 * Key improvements in v2.0.0:
 *  - Supports both GET and HEAD requests.
 *  - Forwards HTTP Range, If-Range, and AbortSignal (instant seek / cancel).
 *  - Fixes Content-Type when Google Drive returns application/octet-stream so
 *    native HTML5 playback starts directly without falling back to FFmpeg.
 *  - Strips headers that break <video> sniffing or playback (nosniff,
 *    Content-Disposition, Content-Encoding, CORP, CSP, Set-Cookie).
 *  - Ensures Accept-Ranges: bytes on successful media responses.
 *  - Marks responses with X-CloudPlayer-Stream: 1 so app.js can distinguish
 *    real Service Worker responses from static host 404 HTML pages.
 *  - Broadcasts structured errors (fileId, status, reason, message) so app.js
 *    never starts FFmpeg for 401/403/404/429/5xx or network failures.
 *  - Acknowledges CP_SET_TOKEN / CP_CLEAR_TOKEN via MessageChannel to eliminate
 *    race conditions on first playback.
 */
'use strict';

const SW_VERSION = '2.0.0';
const APP_SCOPE = self.registration.scope;
const STREAM_PATH = new URL('stream/', APP_SCOPE).pathname;
const tokensByClient = new Map();

const SAFE_MEDIA_MIME_RE = /^(video|audio)\/[A-Za-z0-9.+-]+$|^text\/vtt(?:;\s*charset=utf-8)?$/i;
const MIME_BY_EXT = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  vtt: 'text/vtt; charset=utf-8'
};
const MIME_NORMALIZE = {
  'video/mkv': 'video/x-matroska',
  'video/x-m4v': 'video/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'video/avi': 'video/x-msvideo',
  'video/msvideo': 'video/x-msvideo'
};

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('message', event => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];
  const clientId = event.source && event.source.id;

  if (data.type === 'CP_SW_STATUS') {
    const entry = clientId ? tokensByClient.get(clientId) : null;
    if (port) {
      port.postMessage({
        ok: true,
        version: SW_VERSION,
        scope: APP_SCOPE,
        hasToken: tokenIsValid(entry)
      });
    }
    return;
  }

  if (!clientId) {
    if (port) port.postMessage({ ok: false, reason: 'missing-client-id' });
    return;
  }

  if (data.type === 'CP_SET_TOKEN' && typeof data.token === 'string' && data.token) {
    const entry = { token: data.token, expiresAt: Number(data.expiresAt) || 0 };
    tokensByClient.set(clientId, entry);
    if (port) port.postMessage({ ok: true, hasToken: tokenIsValid(entry) });
    return;
  }

  if (data.type === 'CP_CLEAR_TOKEN') {
    tokensByClient.delete(clientId);
    if (port) port.postMessage({ ok: true, hasToken: false });
  }
});

function tokenIsValid(entry) {
  return Boolean(entry && entry.token && entry.expiresAt > Date.now() + 10000);
}

async function askClientForToken(clientId) {
  if (!clientId) return null;
  const page = await self.clients.get(clientId);
  if (!page) {
    tokensByClient.delete(clientId);
    return null;
  }
  try {
    const answer = await new Promise(resolve => {
      const channel = new MessageChannel();
      const timeout = setTimeout(() => {
        try { channel.port1.close(); } catch (_) { /* ignore */ }
        resolve(null);
      }, 2000);
      channel.port1.onmessage = event => {
        clearTimeout(timeout);
        resolve(event.data || null);
        try { channel.port1.close(); } catch (_) { /* ignore */ }
      };
      page.postMessage({ type: 'CP_GET_TOKEN' }, [channel.port2]);
    });
    if (answer && answer.accessToken && Number(answer.expiresAt) > Date.now() + 10000) {
      const entry = { token: answer.accessToken, expiresAt: Number(answer.expiresAt) };
      tokensByClient.set(clientId, entry);
      return entry.token;
    }
  } catch (_) { /* Page may have closed or navigated away. */ }
  return null;
}

async function getAccessToken(clientId) {
  const cached = tokensByClient.get(clientId);
  if (tokenIsValid(cached)) return cached.token;
  tokensByClient.delete(clientId);
  return askClientForToken(clientId);
}

async function notifyClient(clientId, message) {
  if (!clientId) return;
  try {
    const page = await self.clients.get(clientId);
    if (page) page.postMessage(message);
  } catch (_) { /* ignore */ }
}

function resolveResponseMime(upstreamContentType, mimeHint, extHint) {
  const rawType = String(upstreamContentType || '').split(';')[0].trim().toLowerCase();
  const normalizedUpstream = MIME_NORMALIZE[rawType] || rawType;

  const ext = String(extHint || '').trim().toLowerCase().replace(/^\./, '');
  const safeHintRaw = String(mimeHint || '').trim().toLowerCase();
  const normalizedHint = MIME_NORMALIZE[safeHintRaw] || safeHintRaw;
  const safeHint = SAFE_MEDIA_MIME_RE.test(normalizedHint) ? normalizedHint : '';
  const extMime = MIME_BY_EXT[ext] || '';

  // Subtitle hint always wins when upstream is generic/octet-stream/plain text
  if (ext === 'vtt' || safeHint.startsWith('text/vtt')) {
    return 'text/vtt; charset=utf-8';
  }

  // If Google Drive sent a concrete, valid video/* or audio/* type, prefer it
  // (after normalizing aliases like video/mkv -> video/x-matroska).
  if (normalizedUpstream && /^(video|audio)\//i.test(normalizedUpstream)) {
    return normalizedUpstream;
  }

  // Otherwise Google Drive sent empty or application/octet-stream:
  // supply the safest browser-compatible MIME type so <video> plays natively.
  if (safeHint) return safeHint;
  if (extMime) return extMime;
  return upstreamContentType || 'application/octet-stream';
}

function errorResponse(status, message, reason) {
  return new Response(JSON.stringify({ error: message, reason, status }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-CloudPlayer-Stream': '1',
      'X-CloudPlayer-Error': reason || `http-${status}`
    }
  });
}

async function streamFromDrive(request, fileId, url, clientId) {
  const isProbe = url.searchParams.get('probe') === '1';
  const mimeHint = url.searchParams.get('mime') || '';
  const extHint = url.searchParams.get('ext') || '';

  const token = await getAccessToken(clientId);
  if (!token) {
    if (!isProbe) {
      await notifyClient(clientId, {
        type: 'CP_STREAM_AUTH_REQUIRED',
        fileId,
        status: 401,
        reason: 'missing-token'
      });
    }
    return errorResponse(401, 'CloudPlayer session expired. Reconnect Google Drive.', 'missing-token');
  }

  const upstreamURL = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    Accept: '*/*'
  });

  const range = request.headers.get('Range');
  if (range) headers.set('Range', range);
  const ifRange = request.headers.get('If-Range');
  if (ifRange) headers.set('If-Range', ifRange);

  let upstream;
  try {
    upstream = await fetch(upstreamURL, {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'follow',
      signal: request.signal
    });
  } catch (error) {
    // Browser aborted an obsolete Range request while seeking or switching videos.
    if (error && error.name === 'AbortError') {
      return new Response(null, { status: 499, statusText: 'Client Closed Request' });
    }
    if (!isProbe) {
      await notifyClient(clientId, {
        type: 'CP_STREAM_ERROR',
        fileId,
        status: 502,
        reason: 'network',
        message: 'Google Drive could not be reached. Check your internet connection.'
      });
    }
    return errorResponse(502, 'Unable to reach Google Drive from this browser.', 'network');
  }

  if (upstream.status === 401) {
    tokensByClient.delete(clientId);
    if (!isProbe) {
      await notifyClient(clientId, {
        type: 'CP_STREAM_AUTH_REQUIRED',
        fileId,
        status: 401,
        reason: 'expired-token'
      });
    }
    return errorResponse(401, 'Google Drive access token expired (HTTP 401). Please reconnect.', 'expired-token');
  }

  if (upstream.status === 403 || upstream.status === 404 || upstream.status === 429 || upstream.status >= 500) {
    const reason =
      upstream.status === 403 ? 'forbidden' :
      upstream.status === 404 ? 'not-found' :
      upstream.status === 429 ? 'rate-limited' :
      'upstream-error';
    const message =
      upstream.status === 403 ? 'Google Drive denied access or download quota was exceeded (HTTP 403).' :
      upstream.status === 404 ? 'This file could not be found in Google Drive (HTTP 404).' :
      upstream.status === 429 ? 'Too many requests to Google Drive (HTTP 429). Please wait and retry.' :
      `Google Drive returned a server error (HTTP ${upstream.status}).`;

    if (!isProbe) {
      await notifyClient(clientId, {
        type: 'CP_STREAM_ERROR',
        fileId,
        status: upstream.status,
        reason,
        message
      });
    }

    const errHeaders = new Headers({
      'Content-Type': upstream.headers.get('Content-Type') || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-CloudPlayer-Stream': '1',
      'X-CloudPlayer-Error': reason
    });
    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: errHeaders
    });
  }

  // Forward only safe streaming headers; strip nosniff, Content-Disposition,
  // Content-Encoding, CSP, CORP, Set-Cookie, etc. so native <video> works reliably.
  const responseHeaders = new Headers();
  const passThrough = [
    'Content-Length',
    'Content-Range',
    'Accept-Ranges',
    'ETag',
    'Last-Modified'
  ];
  for (const name of passThrough) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }

  if (!responseHeaders.has('Accept-Ranges')) {
    responseHeaders.set('Accept-Ranges', 'bytes');
  }

  const upstreamType = upstream.headers.get('Content-Type') || '';
  // Guard against Google Drive returning an HTML interstitial/error page with HTTP 200
  if (/text\/html/i.test(upstreamType)) {
    if (!isProbe) {
      await notifyClient(clientId, {
        type: 'CP_STREAM_ERROR',
        fileId,
        status: 502,
        reason: 'unexpected-html',
        message: 'Google Drive returned a web page instead of the media stream.'
      });
    }
    responseHeaders.set('Content-Type', upstreamType);
    responseHeaders.set('X-CloudPlayer-Error', 'unexpected-html');
  } else {
    responseHeaders.set('Content-Type', resolveResponseMime(upstreamType, mimeHint, extHint));
  }

  responseHeaders.set('Cache-Control', 'no-store');
  responseHeaders.set('X-CloudPlayer-Stream', '1');

  // Preserve upstream status (200 / 206) and streaming body. Never buffer the movie.
  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders
  });
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' && request.method !== 'HEAD') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(STREAM_PATH)) return;

  const encodedId = url.pathname.slice(STREAM_PATH.length).split('/')[0];
  let fileId = '';
  try { fileId = decodeURIComponent(encodedId); } catch (_) { /* Invalid path. */ }
  if (!fileId || !/^[A-Za-z0-9_-]{8,200}$/.test(fileId)) {
    event.respondWith(errorResponse(400, 'Invalid Drive file ID.', 'invalid-file-id'));
    return;
  }

  event.respondWith(streamFromDrive(request, fileId, url, event.clientId));
});
