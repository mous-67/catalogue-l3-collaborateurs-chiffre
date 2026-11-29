'use strict';

// Assets live only in the unlocked page. The worker remembers a tab ID as a
// routing hint and can rediscover the tab after the browser restarts the worker.
const scope = new URL(self.registration.scope);
const virtualPrefix = scope.pathname + 'app/';
const tokenPattern = /^[a-f0-9]{32}$/;
const owners = new Map();
const types = {
  html: 'text/html; charset=utf-8', js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  json: 'application/json', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon',
  pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  mp4: 'video/mp4', woff: 'font/woff', woff2: 'font/woff2', txt: 'text/plain; charset=utf-8'
};

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

function isGate(client) {
  if (!client || client.type !== 'window' || client.frameType === 'nested') return false;
  const url = new URL(client.url);
  return url.origin === scope.origin &&
    (url.pathname === scope.pathname || url.pathname === scope.pathname + 'index.html');
}

self.addEventListener('message', event => {
  const message = event.data;
  if (!message || !event.ports[0]) return;
  const validToken = typeof message.token === 'string' && tokenPattern.test(message.token);
  if (message.type === 'l3-attach') {
    const source = event.source;
    const url = source && new URL(source.url);
    const allowed = validToken && url && url.origin === scope.origin && source.type === 'window' &&
      source.frameType !== 'top-level' && url.pathname === virtualPrefix + message.token + '/_gate' &&
      typeof message.proof === 'string' && tokenPattern.test(message.proof);
    event.waitUntil((allowed
      ? relay({type: 'l3-confirm', token: message.token, proof: message.proof, clientId: source.id})
      : Promise.resolve(false)
    ).then(ok => event.ports[0].postMessage({ok: ok === true}),
      () => event.ports[0].postMessage({ok: false})));
    return;
  }
  if (message.type !== 'l3-open') return;
  const ok = validToken && isGate(event.source);
  if (ok) {
    // Reopening the gate in one tab revokes that tab's previous routing hint.
    for (const [token, clientId] of owners) {
      if (clientId === event.source.id) owners.delete(token);
    }
    owners.set(message.token, event.source.id);
  }
  if (event.ports[0]) event.ports[0].postMessage({ok});
});

function askGate(client, message) {
  return new Promise(resolve => {
    const {port1, port2} = new MessageChannel();
    const finish = result => {
      clearTimeout(timeout);
      port1.close();
      resolve(result);
    };
    const timeout = setTimeout(() => finish(null), 6000);
    port1.onmessage = event => {
      const reply = event.data || {};
      if (message.type === 'l3-confirm') finish(reply.ok === true);
      else finish(reply.blob instanceof Blob ? reply.blob : null);
    };
    port1.onmessageerror = () => finish(null);
    try {
      client.postMessage(message, [port2]);
    } catch {
      port2.close();
      finish(null);
    }
  });
}

async function relay(message) {
  const token = message.token;
  const id = owners.get(token);
  if (id) {
    const owner = await self.clients.get(id);
    if (isGate(owner)) return askGate(owner, message);
    owners.delete(token);
  }
  const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
  const gates = windows.filter(isGate);
  if (!gates.length) return null;
  return new Promise(resolve => {
    let pending = gates.length;
    let found = false;
    for (const client of gates) {
      askGate(client, message).then(reply => {
        if (reply && !found) {
          found = true;
          owners.set(token, client.id);
          resolve(reply);
        }
        if (--pending === 0 && !found) resolve(null);
      });
    }
  });
}

function headers() {
  return new Headers({
    'Cache-Control': 'private, no-store, max-age=0',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff'
  });
}

function assetPath(raw) {
  try {
    const parts = raw.split('/').map(decodeURIComponent);
    if (parts.some(part => !part || part === '.' || part === '..' || /[\/\\\u0000-\u001f\u007f]/.test(part))) return null;
    return parts.join('/');
  } catch {
    return null;
  }
}

function readRange(value, length) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!length || !match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return suffix > 0 ? [Math.max(0, length - suffix), length - 1] : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), length - 1) : length - 1;
  return start < length && start <= end ? [start, end] : null;
}

// This small public document contains no catalogue data. The parent provides
// a one-use secret only to its own iframe. The worker takes the iframe client
// ID from the browser, so a second tab cannot gain access by copying a URL.
function bootstrapFrame() {
  const token = location.pathname.split('/').at(-2);
  const origin = location.origin;
  if (window === parent) return;

  function handleDownloads(event) {
    const element = event.target.closest && event.target.closest('a[href]');
    if (!element || event.defaultPrevented) return;
    const target = new URL(element.href);
    const directory = new URL('./', location.href);
    if (target.origin !== origin || !target.pathname.startsWith(directory.pathname)) return;
    if (!element.hasAttribute('download') && !/\.(pdf|xlsx)$/i.test(target.pathname)) return;
    event.preventDefault();
    const filename = element.download || decodeURIComponent(target.pathname.split('/').pop());
    const preview = !element.hasAttribute('download') && element.target === '_blank'
      ? window.open('about:blank', '_blank') : null;
    if (preview) preview.opener = null;
    fetch(target.href, {cache: 'no-store'}).then(async response => {
      if (!response.ok) throw new Error();
      const url = URL.createObjectURL(await response.blob());
      if (preview) preview.location.replace(url);
      else {
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.append(link);
        link.click();
        link.remove();
      }
      setTimeout(() => URL.revokeObjectURL(url), 300000);
    }).catch(() => {
      if (preview) preview.close();
      window.alert('Le fichier est indisponible. Actualisez la page de déverrouillage.');
    });
  }

  async function start(event) {
    const message = event.data;
    if (event.source !== parent || event.origin !== origin || !message ||
        message.type !== 'l3-start' || message.token !== token) return;
    window.removeEventListener('message', start);
    try {
      const controller = navigator.serviceWorker.controller;
      if (!controller) throw new Error();
      const {port1, port2} = new MessageChannel();
      const attached = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { port1.close(); reject(new Error()); }, 9000);
        port1.onmessage = event => {
          clearTimeout(timer);
          port1.close();
          resolve(event.data && event.data.ok === true);
        };
      });
      controller.postMessage({type: 'l3-attach', token, proof: message.proof}, [port2]);
      if (!await attached) throw new Error();
      const index = new URL('index.html', location.href);
      index.hash = location.hash;
      history.replaceState(null, '', index.href);
      const response = await fetch(index.href, {cache: 'no-store'});
      if (!response.ok) throw new Error();
      const html = await response.text();
      document.open();
      document.write(html);
      document.close();
      document.addEventListener('click', handleDownloads, true);
    } catch {
      document.body.textContent = 'Impossible de charger le site. Actualisez la page de déverrouillage.';
      parent.postMessage({type: 'l3-frame-error', token}, origin);
    }
  }
  window.addEventListener('message', start);
  parent.postMessage({type: 'l3-frame-ready', token}, origin);
}

async function serve(request, relative, clientId) {
  const out = headers();
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    out.set('Allow', 'GET, HEAD');
    return new Response(null, {status: 405, headers: out});
  }
  const slash = relative.indexOf('/');
  const token = relative.slice(0, slash);
  const path = slash >= 0 && assetPath(relative.slice(slash + 1) || 'index.html');
  if (!path || !tokenPattern.test(token)) return new Response(null, {status: 404, headers: out});
  if (path === '_gate') {
    out.set('Content-Type', 'text/html; charset=utf-8');
    const html = '<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
      '<title>Ouverture du site</title><body>Ouverture du site…<script>(' + bootstrapFrame.toString() + ')();</script></body></html>';
    return new Response(request.method === 'HEAD' ? null : html, {headers: out});
  }
  if (!clientId) return new Response(null, {status: 404, headers: out});
  const blob = await relay({type: 'l3-read', token, path, clientId});
  if (!blob) return new Response(null, {status: 404, headers: out});
  const extension = path.split('.').pop().toLowerCase();
  out.set('Content-Type', types[extension] || blob.type || 'application/octet-stream');
  out.set('Accept-Ranges', 'bytes');
  const range = request.headers.get('Range');
  let body = blob;
  let status = 200;
  if (range && request.method === 'GET') {
    const bounds = readRange(range, blob.size);
    if (!bounds) {
      out.set('Content-Range', 'bytes */' + blob.size);
      return new Response(null, {status: 416, headers: out});
    }
    const [start, end] = bounds;
    out.set('Content-Range', 'bytes ' + start + '-' + end + '/' + blob.size);
    body = blob.slice(start, end + 1);
    status = 206;
  }
  out.set('Content-Length', String(body.size));
  return new Response(request.method === 'HEAD' ? null : body, {status, headers: out});
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin === scope.origin && url.pathname.startsWith(virtualPrefix)) {
    event.respondWith(serve(event.request, url.pathname.slice(virtualPrefix.length), event.clientId)
      .catch(() => new Response(null, {status: 503, headers: headers()})));
  }
});
