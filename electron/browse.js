// "Pick in a window": opens a page in a normal browser window so the user can click the server,
// episode or sub/dub button they want and press play. Every stream or video the window then loads
// is caught (lib/captures.js), with the headers and cookies it was loaded with, and named after the
// button clicked last. Needed for sites that keep one address for many videos and only switch the
// stream when a button is clicked.
//
// The window is a sandboxed browser with its own session ("persist:imadia-pick"): sign-ins made in
// it are kept, but it shares nothing with the app's own page. Pop-ups (usually ads), downloads and
// requests to this computer or the local network are blocked.
import net from 'node:net';
import { BrowserWindow, session } from 'electron';
import { addCapture, hideVariants, setBrowseWindow } from '../lib/captures.js';
import { rememberRequest } from '../lib/scanner.js';
import { SEGMENT, kindFromContentType, kindOf, streamType } from '../lib/extract.js';
import { safeFetch } from '../lib/net.js';

const PARTITION = 'persist:imadia-pick';
const WORLD = 1012; // the isolated script world the click recorder runs in (pages can't reach it)
const TITLE = 'Imadia: click the video or server you want, then press play';
let win = null;
let caught = 0;
let ses = null;
const sentHeaders = new Map(); // url -> headers the window sent (recent requests only)

// Addresses on this computer or the local network (IP literals and local names; the page could
// otherwise reach the app's own server or a router).
function localAddress(raw) {
  let host;
  try {
    host = new URL(raw).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return true;
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(host)) return host === '::1' || host === '::' || /^(fc|fd|fe80)/.test(host) || host.startsWith('::ffff:');
  return false;
}

const header = (headers, name) => {
  for (const [k, v] of Object.entries(headers || {})) if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : v;
  return '';
};

// What a finished request was: 'hls' | 'dash' | 'video' | 'audio', or null for anything else.
function mediaKind(d) {
  if (!/^https?:/i.test(d.url) || d.statusCode >= 400) return null;
  const ct = header(d.responseHeaders, 'content-type');
  // A piece of a stream (its address may still mention the manifest it belongs to).
  if (SEGMENT.test(d.url) || /mp2t|iso\.segment|video\/iso/i.test(ct)) return null;
  const st = streamType(d.url) || (/mpegurl/i.test(ct) ? 'hls' : /dash\+xml/i.test(ct) ? 'dash' : null);
  if (st) return st === 'hls' ? 'hls' : 'dash';
  const k = kindFromContentType(ct) || (d.resourceType === 'media' ? kindOf(d.url, 'video') : null);
  if (k !== 'video' && k !== 'audio') return null;
  // A whole file (its first range request also counts): skip tiny clips such as UI sounds.
  const total = Number(/\/(\d+)$/.exec(header(d.responseHeaders, 'content-range'))?.[1] || header(d.responseHeaders, 'content-length') || 0);
  return total && total < 300_000 ? null : k;
}

// Runs in the isolated world of each page: remembers the text of the last thing clicked
// (with its section's name, e.g. "SUB · HD-2").
const CLICK_RECORDER = `(() => {
  if (globalThis.__imadiaRecorder) return;
  globalThis.__imadiaRecorder = true;
  const textOf = (el) => (el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  document.addEventListener('click', (e) => {
    const el = e.target instanceof Element && e.target.closest('button, a, li, [role="button"], [role="tab"], [data-id], [data-server], [data-link], [data-src], [onclick]');
    if (!el) return;
    const t = textOf(el);
    if (!t || t.length > 50) return;
    let group = '';
    for (let p = el.parentElement, n = 0; p && n < 4 && !group; p = p.parentElement, n++) {
      const a = p.getAttribute('data-type') || p.getAttribute('data-lang');
      if (a && a.length <= 12 && !/^\\d+$/.test(a)) group = a.toUpperCase();
    }
    globalThis.__imadiaClick = { text: group && group.toLowerCase() !== t.toLowerCase() ? group + ' · ' + t : t, at: Date.now() };
  }, true);
  // A server / stream chosen from a drop-down list.
  document.addEventListener('change', (e) => {
    const sel = e.target;
    if (!(sel instanceof HTMLSelectElement)) return;
    const t = (sel.selectedOptions[0]?.textContent || '').replace(/\\s+/g, ' ').trim();
    if (t && t.length <= 50) globalThis.__imadiaClick = { text: t, at: Date.now() };
  }, true);
})()`;

async function lastClick() {
  try {
    const c = await win.webContents.executeJavaScriptInIsolatedWorld(WORLD, [{ code: 'globalThis.__imadiaClick || null' }]);
    return c && Date.now() - c.at < 120_000 ? String(c.text).slice(0, 60) : '';
  } catch {
    return '';
  }
}

// The headers to download a caught address with: the window's own, plus its cookies for it.
async function headersFor(url) {
  const sent = sentHeaders.get(url) || {};
  const h = {};
  for (const k of ['referer', 'origin', 'user-agent']) if (header(sent, k)) h[k] = header(sent, k);
  try {
    const cookies = await ses.cookies.get({ url });
    if (cookies.length) h.cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch {
    /* none */
  }
  return h;
}

// A master playlist lists its quality versions and audio/subtitle playlists: those are part of the
// same video, so only the master is listed. (Read again here: the window's answers can't be read.)
async function hideParts(url, headers) {
  try {
    const r = await safeFetch(url, { referer: headers, timeout: 15000 });
    if (!r.ok) return;
    const body = (await r.text()).slice(0, 2_000_000);
    if (body.includes('#EXT-X-I-FRAMES-ONLY')) return hideVariants([url]);
    const parts = [];
    for (const line of body.split(/\r?\n/)) {
      const l = line.trim();
      let u = null;
      if (l && !l.startsWith('#') && body.includes('#EXT-X-STREAM-INF')) u = l;
      else if (/^#EXT-X-(MEDIA|I-FRAME-STREAM-INF):/.test(l)) u = /URI="([^"]+)"/.exec(l)?.[1];
      if (u) {
        try {
          parts.push(new URL(u, r.url || url).href);
        } catch {
          /* not an address */
        }
      }
    }
    if (parts.length) hideVariants(parts);
  } catch {
    /* unreachable now: keep it listed */
  }
}

function setUpSession() {
  if (ses) return;
  ses = session.fromPartition(PARTITION);
  // Look like the browser it is, not "Electron" (some sites refuse unknown browsers).
  ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|imadia|Imadia)\/\S+/g, ''));
  ses.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'fullscreen'));
  ses.setPermissionCheckHandler((_wc, perm) => perm === 'fullscreen');
  ses.on('will-download', (e) => e.preventDefault());

  const urls = ['http://*/*', 'https://*/*'];
  ses.webRequest.onBeforeRequest({ urls }, (d, cb) => cb({ cancel: localAddress(d.url) }));
  ses.webRequest.onSendHeaders({ urls }, (d) => {
    if (d.resourceType === 'mainFrame' || d.resourceType === 'image' || d.resourceType === 'stylesheet' || d.resourceType === 'font') return;
    sentHeaders.set(d.url, d.requestHeaders);
    if (sentHeaders.size > 400) sentHeaders.delete(sentHeaders.keys().next().value);
  });
  ses.webRequest.onCompleted({ urls }, async (d) => {
    const kind = mediaKind(d);
    if (!kind || !win || win.isDestroyed()) return;
    const headers = await headersFor(d.url);
    rememberRequest(d.url, headers); // downloads repeat exactly these
    const c = addCapture({
      url: d.url,
      kind,
      page: win.webContents.getURL(),
      title: win.webContents.getTitle(),
      label: await lastClick(),
    });
    if (!c) return;
    caught++;
    win.setTitle(`${TITLE} (${caught} caught)`);
    if (kind === 'hls') hideParts(d.url, headers);
  });
}

function openWindow(url, parent) {
  setUpSession();
  if (win && !win.isDestroyed()) {
    win.loadURL(url);
    win.show();
    win.focus();
    return;
  }
  caught = 0;
  win = new BrowserWindow({
    width: 1200,
    height: 860,
    title: TITLE,
    webPreferences: {
      partition: PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      backgroundThrottling: false,
    },
  });
  // Keep the instructions in the title bar (the page's own title is shown in the app's list).
  win.on('page-title-updated', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); // pop-ups: almost always ads
  win.webContents.on('will-navigate', (e, to) => {
    if (!/^https?:/i.test(to)) e.preventDefault();
  });
  win.webContents.on('dom-ready', () => {
    win?.webContents.executeJavaScriptInIsolatedWorld(WORLD, [{ code: CLICK_RECORDER }]).catch(() => {});
  });
  win.on('closed', () => {
    win = null;
    const main = parent;
    if (main && !main.isDestroyed()) main.focus();
  });
  win.loadURL(url);
}

export function setUpBrowse(getMainWindow) {
  setBrowseWindow({
    open: (url) => openWindow(url, getMainWindow()),
    opened: () => !!win && !win.isDestroyed(),
  });
}
