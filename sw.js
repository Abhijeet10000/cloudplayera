/*
 * CloudPlayer GitHub Pages Service Worker
 * Browser-side streaming bridge only: no server, no video proxy, no movie cache.
 * Each page client has its own token slot so two signed-in tabs cannot overwrite
 * one another's Google account session.
 */
'use strict';

const APP_SCOPE = self.registration.scope;
const STREAM_PATH = new URL('stream/', APP_SCOPE).pathname;
const tokensByClient = new Map();

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('message', event => {
  const data = event.data || {};
  const clientId = event.source && event.source.id;
  if (!clientId) return;
  if (data.type === 'CP_SET_TOKEN' && typeof data.token === 'string') {
    tokensByClient.set(clientId, { token: data.token, expiresAt: Number(data.expiresAt) || 0 });
  } else if (data.type === 'CP_CLEAR_TOKEN') {
    tokensByClient.delete(clientId);
  }
});

function tokenIsValid(entry) {
  return Boolean(entry && entry.token && entry.expiresAt > Date.now() + 10000);
}

async function askClientForToken(clientId) {
  if (!clientId) return null;
  const page = await self.clients.get(clientId);
  if (!page) return null;
  try {
    const answer = await new Promise(resolve => {
      const channel = new MessageChannel();
      const timeout = setTimeout(() => resolve(null), 1800);
      channel.port1.onmessage = event => {
        clearTimeout(timeout);
        resolve(event.data || null);
        channel.port1.close();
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
  const page = await self.clients.get(clientId);
  if (page) page.postMessage(message);
}

async function streamFromDrive(request, fileId, clientId) {
  const token = await getAccessToken(clientId);
  if (!token) {
    await notifyClient(clientId, { type: 'CP_STREAM_AUTH_REQUIRED', reason: 'missing-token' });
    return new Response('CloudPlayer session expired. Reconnect Google Drive.', {
      status: 401,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }

  const upstreamURL = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  const headers = new Headers({ Authorization: `Bearer ${token}`, Accept: '*/*' });
  const range = request.headers.get('Range');
  if (range) headers.set('Range', range);
  const ifRange = request.headers.get('If-Range');
  if (ifRange) headers.set('If-Range', ifRange);

  let upstream;
  try {
    upstream = await fetch(upstreamURL, {
      method: 'GET',
      headers,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'follow'
    });
  } catch (_) {
    await notifyClient(clientId, {
      type: 'CP_STREAM_ERROR',
      reason: 'network',
      message: 'Google Drive could not be reached. Check your connection and browser CORS support.'
    });
    return new Response('Unable to reach Google Drive from this browser.', {
      status: 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }

  if (upstream.status === 401) {
    tokensByClient.delete(clientId);
    await notifyClient(clientId, { type: 'CP_STREAM_AUTH_REQUIRED', reason: 'expired-token' });
  } else if (upstream.status === 403) {
    await notifyClient(clientId, {
      type: 'CP_STREAM_ERROR',
      reason: 'forbidden',
      message: 'Google Drive denied this file. Check its sharing permissions and download restrictions.'
    });
  }

  // Preserve upstream status, Range headers and streaming body. Never buffer the movie.
  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.set('Cache-Control', 'no-store');
  responseHeaders.delete('Set-Cookie');
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders
  });
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(STREAM_PATH)) return;

  const encodedId = url.pathname.slice(STREAM_PATH.length).split('/')[0];
  let fileId = '';
  try { fileId = decodeURIComponent(encodedId); } catch (_) { /* Invalid path. */ }
  if (!fileId || !/^[A-Za-z0-9_-]{8,200}$/.test(fileId)) {
    event.respondWith(new Response('Invalid Drive file ID.', { status: 400 }));
    return;
  }
  event.respondWith(streamFromDrive(request, fileId, event.clientId));
});
