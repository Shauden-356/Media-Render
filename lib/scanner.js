// Finds media on a page. Uses a real headless browser (Playwright) so media that
// scripts load after the page opens is caught; falls back to a plain HTML scan.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { chromium } from 'playwright-core';
import { assertPublicUrl, safeFetch } from './net.js';
import {
  makeCollector,
  extractFromDocument,
  kindOf,
  kindFromContentType,
  isMediaUrl,
  nameOf,
  SEGMENT,
  embedTarget,
  streamType,
} from './extract.js';
import { probeUrl } from './probe.js';
import { browserCookies } from './cookies.js';
import { cfg } from './config.js';

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const MAX_ITEMS = 500;

// What the browser sent when it loaded each stream or video file. Sites often accept a
// stream only with the player's own Referer/Origin/cookies (the player is frequently a
// frame on another site), so downloads repeat exactly these instead of guessing.
const sentHeaders = new Map(); // url -> { headers, at }
const KEEP_HEADERS = ['referer', 'origin', 'cookie', 'user-agent'];

export function rememberRequest(url, all) {
  const headers = {};
  for (const k of KEEP_HEADERS) if (all[k]) headers[k] = all[k];
  sentHeaders.delete(url);
  sentHeaders.set(url, { headers, at: Date.now() });
  if (sentHeaders.size > 500) sentHeaders.delete(sentHeaders.keys().next().value);
}

// Headers to fetch `url` with, if a recent scan saw the browser load it (else null).
export function requestFor(url) {
  const e = sentHeaders.get(url);
  return e && Date.now() - e.at < 3 * 3600_000 ? e.headers : null;
}

// Only a couple of browsers at once; each one is memory hungry.
let active = 0;
const waiters = [];
async function acquire() {
  if (active < cfg.maxScans) {
    active++;
    return;
  }
  await new Promise((resolve) => waiters.push(resolve));
}
function release() {
  const next = waiters.shift();
  if (next) next();
  else active--;
}

// Runs inside the page: reads media from the live DOM, computed styles,
// pseudo-elements and shadow roots (things that only exist after scripts run).
function collectFromDom() {
  const out = [];
  const push = (u, k) => {
    if (u) out.push([u, k]);
  };
  const urlsIn = (v) => {
    const r = [];
    if (!v || v === 'none') return r;
    const re = /url\((['"]?)(.*?)\1\)/g;
    let m;
    while ((m = re.exec(v))) r.push(m[2]);
    return r;
  };
  let count = 0;
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (++count > 20000) return;
      if (el.shadowRoot) walk(el.shadowRoot);
      const tag = el.tagName.toUpperCase();
      if (tag === 'IMG') push(el.currentSrc || el.src, 'image');
      else if (tag === 'VIDEO') {
        push(el.currentSrc || el.src, 'video');
        push(el.poster, 'image');
      } else if (tag === 'AUDIO') push(el.currentSrc || el.src, 'audio');
      else if (tag === 'SOURCE') {
        const p = el.parentElement && el.parentElement.tagName.toUpperCase();
        push(el.src, p === 'VIDEO' ? 'video' : p === 'AUDIO' ? 'audio' : 'image');
      } else if (tag === 'IMAGE') push(el.href && el.href.baseVal, 'image');
      const cs = getComputedStyle(el);
      urlsIn(cs.backgroundImage).forEach((u) => push(u, 'image'));
      urlsIn(cs.listStyleImage).forEach((u) => push(u, 'image'));
      if (count < 4000) {
        for (const ps of ['::before', '::after']) {
          urlsIn(getComputedStyle(el, ps).backgroundImage).forEach((u) => push(u, 'image'));
        }
      }
    }
  };
  walk(document);
  return out;
}

const PLAY_BUTTONS = [
  '.vjs-big-play-button',
  '.jw-icon-display',
  '.jw-display-icon-container',
  '.plyr__control--overlaid',
  '.art-control-play',
  'button[aria-label*="play" i]',
  '[class*="play-button" i]',
  '[class*="play-btn" i]',
  '[class*="btn-play" i]',
  '#play',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

// Runs inside the page: the buttons that switch the player to another video without leaving the
// page (servers, mirrors, sub/dub, qualities, episodes listed in place). Many sites keep the same
// address and only swap the stream when one is clicked, so the scan clicks each of them in turn.
// Marks each with data-imadia-src="<n>" and returns [{ i, label, active }] (at most 14).
function findSourceButtons() {
  const HINT = /server|source|mirror|\bhost|episode|\bep[-_]|player|quality|stream|embed|\bsub\b|\bsubs?[-_]|\bdub|\blang|audio|\bsv[-_]|\bsrv/i;
  const PRIORITY = /server|source|mirror|\bhost|\bsub|\bdub|\bsv|\bsrv|quality|lang|audio/i;
  const SKIP = /log ?in|sign ?(in|up)|register|share|comment|report|download app|bookmark|watch ?list|follow|subscribe|menu|search|close|cookie|accept|discord|telegram|reddit|twitter|facebook|light|dark|theme|autoplay|auto ?next|auto ?skip|expand|zoom|^(play|pause|stop|mute|unmute|apply|reload|seek|replay|fullscreen|volume)\b|seek to|playback|rate|speed|metrics|statistics|timeline|[+-] ?\d+ ?s$/i;
  const DATA = /^data-(id|ep|episode|server|source|link|src|video|embed|url|hash|type|lang|sv|player|stream|vid|file|iframe|linkid|server-id|serverid)$/i;
  const cls = (e) => `${e.id || ''} ${typeof e.className === 'string' ? e.className : ''}`;
  // A real link opens another page (which has an address of its own to scan): not a source button.
  // "#…" and "javascript:" links only run the page's script.
  const realLink = (a) => {
    const h = (a.getAttribute('href') || '').trim();
    return !!h && !h.startsWith('#') && !/^javascript:/i.test(h);
  };
  const navigates = (el) => {
    const a = el.closest('a[href]');
    return (a && realLink(a)) || [...el.querySelectorAll('a[href]')].some(realLink);
  };
  const hint = (el) => {
    for (let e = el, n = 0; e && n < 4; e = e.parentElement, n++) if (HINT.test(cls(e))) return cls(e);
    return null;
  };
  const hasData = (el) => [...el.attributes].some((a) => DATA.test(a.name));
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 8 && r.height > 8 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const textOf = (el) =>
    (el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();

  const found = [];
  for (const el of document.querySelectorAll('button, a, li, span, div, [role="button"], [role="tab"], [onclick]')) {
    if (el.closest('footer, form')) continue;
    const h = hint(el);
    // A data attribute naming a source/episode, or a button inside something called "servers" etc.
    if (!hasData(el) && !(h && el.matches('button, a, li, [role="button"], [role="tab"], [onclick]'))) continue;
    if (navigates(el)) continue;
    const t = textOf(el);
    if (!t || t.length > 40 || SKIP.test(t)) continue;
    if (!visible(el)) continue;
    found.push({ el, t, h: h || '' });
  }
  // The innermost of nested matches (a link inside a list item: the link).
  const leaves = found.filter((c) => !found.some((o) => o !== c && c.el.contains(o.el))).slice(0, 400);
  const holds = (e) => leaves.some((c) => e.contains(c.el));
  // Real source lists have several entries side by side: the nearest ancestor holding 2+ of them.
  const groupOf = (el) => {
    for (let e = el.parentElement, n = 0; e && n < 4; e = e.parentElement, n++) {
      if (leaves.filter((c) => e.contains(c.el)).length >= 2) return e;
    }
    return null;
  };
  // The entry's heading ("SUB:", "Dub", "Servers"): a data attribute on a wrapper, or a short
  // heading-like text (a label, not a menu or link) placed before the entry inside its section.
  const HEADING = /^(H[1-6]|SPAN|LABEL|STRONG|B|DT|P|LEGEND)$/;
  const headingLike = (p) =>
    (HEADING.test(p.tagName) || /title|label|name|head|type|caption/i.test(cls(p))) &&
    !p.matches('nav, a, button') &&
    !p.querySelector('a, button, nav, iframe, video');
  const titleOf = (el) => {
    for (let e = el.parentElement, n = 0; e && n < 4; e = e.parentElement, n++) {
      const attr = e.getAttribute('data-type') || e.getAttribute('data-lang') || e.getAttribute('data-category');
      if (attr && attr.length <= 12 && !/^\d+$/.test(attr)) return attr.toUpperCase();
      for (let p = e.previousElementSibling, k = 0; p && k < 8; p = p.previousElementSibling, k++) {
        if (holds(p)) continue; // an earlier entry of the same list
        if (!headingLike(p)) break;
        const t = textOf(p);
        if (t && t.length <= 24) return t.replace(/[:：]\s*$/, '');
        break;
      }
    }
    return '';
  };
  const groups = new Map();
  for (const c of leaves) {
    const g = groupOf(c.el);
    if (!g) continue;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(c);
  }
  const lists = [...groups.values()];
  const strong = lists.filter((l) => PRIORITY.test(l[0].h) || HINT.test(l[0].h));
  const weak = lists.filter((l) => !strong.includes(l));
  strong.sort((a, b) => Number(PRIORITY.test(b[0].h)) - Number(PRIORITY.test(a[0].h)));
  const out = [];
  const addButtons = (groupsToAdd) => {
    for (const list of groupsToAdd) {
      for (const c of list.slice(0, 8)) {
        if (out.length >= 14) return;
        const i = out.length;
        c.el.setAttribute('data-imadia-src', String(i));
        // The entry or its wrapper marked as the one playing now.
        let active = false;
        for (let e = c.el, n = 0; e && n < 2 && !active; e = e.parentElement, n++) {
          active =
            /(^|\s)(active|selected|current|is-active|on)(\s|$)/i.test(typeof e.className === 'string' ? e.className : '') ||
            e.getAttribute('aria-selected') === 'true' ||
            e.getAttribute('aria-pressed') === 'true';
        }
        const title = titleOf(c.el);
        const label = title && title.toLowerCase() !== c.t.toLowerCase() ? `${title} · ${c.t}` : c.t;
        out.push({ i, label: label.slice(0, 60), active });
      }
    }
  };
  // Drop-down lists of servers / qualities / streams: each option is tried like a button.
  const addSelects = () => {
    let j = 0;
    for (const sel of document.querySelectorAll('select')) {
      if (out.length >= 14) return;
      if (!HINT.test(`${cls(sel)} ${sel.name || ''}`) || !visible(sel) || sel.options.length < 2 || sel.closest('footer, form')) continue;
      sel.setAttribute('data-imadia-sel', String(j));
      const title = (sel.id && document.querySelector(`label[for="${CSS.escape(sel.id)}"]`)?.textContent.trim()) || titleOf(sel);
      for (const o of [...sel.options].filter((x) => x.value && !x.disabled).slice(0, 8)) {
        if (out.length >= 14) return;
        const t = (o.textContent || o.value).replace(/\s+/g, ' ').trim().slice(0, 40);
        const label = title && title.length <= 24 ? `${title.replace(/[:：]\s*$/, '')} · ${t}` : t;
        out.push({ i: out.length, label: label.slice(0, 60), active: o.selected, select: j, value: o.value });
      }
      j++;
    }
  };
  addButtons(strong);
  addSelects();
  addButtons(weak);
  return out;
}

// Stream addresses written in a response body (JSON from a player's API, often with "\/"
// escaped slashes), resolved against the response's own address.
function streamUrlsIn(body, base) {
  const out = new Set();
  const text = body.replace(/\\\//g, '/');
  for (const [m] of text.matchAll(/(?:https?:)?\/\/[^\s"'<>\\]+?\.(?:m3u8|mpd)(?:\?[^\s"'<>\\]*)?/gi)) {
    try {
      out.add(new URL(m, base).href);
    } catch {
      /* not an address */
    }
    if (out.size >= 20) break;
  }
  return out;
}

// Start every <video> in every frame, muted (browsers allow muted autoplay).
async function startVideos(page) {
  await Promise.allSettled(
    page.frames().map((frame) =>
      frame.evaluate(() => {
        for (const video of document.querySelectorAll('video')) {
          video.muted = true;
          video.playsInline = true;
          video.play().catch(() => {});
        }
      })
    )
  );
}

// Many players only start (and only then request their playlist) after a click: on their play
// button, which may sit inside the player's frame, or anywhere on the player itself.
// Returns false when the page has nothing that looks like a player.
async function clickToPlay(page) {
  let clicked = false;
  for (const frame of page.frames()) {
    for (const sel of PLAY_BUTTONS) {
      try {
        const el = frame.locator(sel).first();
        if (await el.isVisible({ timeout: 200 })) {
          await el.click({ timeout: 700 });
          clicked = true;
        }
      } catch {
        /* not there, covered, or the frame went away */
      }
    }
  }
  // The middle of the biggest video, player frame or player box on the page.
  const spot = await page
    .evaluate(() => {
      let best = null;
      for (const el of document.querySelectorAll('video, iframe, [id*="player" i], [class*="player" i]')) {
        const r = el.getBoundingClientRect();
        const area = r.width * r.height;
        if (r.width < 200 || r.height < 120 || getComputedStyle(el).visibility === 'hidden') continue;
        if (!best || area > best.area) best = { el, area };
      }
      if (!best) return null;
      best.el.scrollIntoView({ block: 'center' });
      const r = best.el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })
    .catch(() => null);
  if (spot) await page.mouse.click(spot.x, spot.y).catch(() => {});
  return clicked || !!spot;
}

// Uses a browser already on the computer (Edge ships with Windows; Chrome is common on
// Macs), so the app doesn't carry its own copy. Without one, Playwright's small headless
// browser is downloaded once (to PLAYWRIGHT_BROWSERS_PATH). CHROME_PATH overrides all of this.
const CHANNELS = process.platform === 'win32' ? ['msedge', 'chrome'] : ['chrome', 'msedge'];
let working; // launch options that worked last time
let installing = null;

function installHeadlessShell() {
  installing ??= new Promise((resolve) => {
    // Inside the packaged app the package lives in app.asar.unpacked.
    const pkg = createRequire(import.meta.url).resolve('playwright-core/package.json');
    const cli = path.join(path.dirname(pkg), 'cli.js').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
    console.log('Downloading the page-scanner browser…');
    spawn(process.execPath, [cli, 'install', '--only-shell', 'chromium'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: 'ignore',
    })
      .on('error', () => resolve(false))
      .on('close', (code) => {
        if (code !== 0) installing = null; // allow another try later
        resolve(code === 0);
      });
  });
  return installing;
}

async function launchBrowser(options) {
  if (process.env.CHROME_PATH) return chromium.launch({ ...options, executablePath: process.env.CHROME_PATH });
  if (working) return chromium.launch({ ...options, ...working });
  for (const extra of [...CHANNELS.map((channel) => ({ channel })), {}]) {
    try {
      const browser = await chromium.launch({ ...options, ...extra });
      working = extra;
      return browser;
    } catch {
      /* not installed; try the next one */
    }
  }
  installHeadlessShell();
  throw new Error('No browser for the page scanner yet.');
}

// Called at start-up so a missing scanner browser is fetched before the first scan.
export async function prepareScanner() {
  try {
    await (await launchBrowser({ headless: true })).close();
  } catch {
    if (await installing) console.log('Page-scanner browser ready.');
  }
}

async function renderPage(startUrl, deadline, signal, explore = 0) {
  if (signal?.aborted) throw new Error('Cancelled.');
  const browser = await launchBrowser({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  // Cancel closes the browser at once; whatever the scan was waiting for then fails.
  const stop = () => browser.close().catch(() => {});
  signal?.addEventListener('abort', stop, { once: true });

  const netItems = [];
  const netStreams = new Set();
  const apiStreams = new Set(); // stream addresses inside the player's own API answers (XHR/fetch)
  const frameUrls = new Set(); // every address an embedded frame loaded (players often move on)
  const variants = new Set(); // quality variants listed inside a master playlist (same video again)

  try {
    // The installed browser's own identity, minus "Headless" (some sites refuse headless browsers
    // outright); downloads later repeat it, since it is what the stream was loaded with.
    const ua = await browser
      .newBrowserCDPSession()
      .then((s) => s.send('Browser.getVersion'))
      .then((v) => v.userAgent.replace(/HeadlessChrome/g, 'Chrome'))
      .catch(() => UA);
    const context = await browser.newContext({
      userAgent: ua,
      viewport: { width: 1366, height: 900 },
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    // The user's sign-in cookies, so pages show what they show when logged in. (A malformed one
    // fails the whole batch, so then add them one by one and skip the bad ones.)
    const jar = await browserCookies();
    if (jar.length) {
      await context.addCookies(jar).catch(async () => {
        for (const c of jar) await context.addCookies([c]).catch(() => {});
      });
    }
    // Notice DRM (Widevine/FairPlay…): such video is encrypted for licensed players only, so the
    // user gets a clear answer instead of every method failing. (Only reported when nothing else
    // downloadable turns up, since some sites merely probe for DRM support.)
    await context.addInitScript(() => {
      const ask = navigator.requestMediaKeySystemAccess;
      if (!ask) return;
      navigator.requestMediaKeySystemAccess = function (keySystem, ...rest) {
        window.__mzDrm = String(keySystem);
        return ask.call(this, keySystem, ...rest);
      };
    });
    const page = await context.newPage();
    // Clicking a player often opens an ad tab: close those.
    context.on('page', (p) => p !== page && p.close().catch(() => {}));

    // Every request the page makes must go to a public address.
    const hostCache = new Map();
    const allowed = (u) => {
      const host = new URL(u).hostname;
      if (!hostCache.has(host)) {
        hostCache.set(host, assertPublicUrl(u).then(() => true, () => false));
      }
      return hostCache.get(host);
    };

    await context.route('**/*', async (route) => {
      try {
        const req = route.request();
        const u = req.url();
        if (!/^https?:/i.test(u)) return await route.continue();
        if (!(await allowed(u))) return await route.abort('blockedbyclient');
        const type = req.resourceType();
        if (type === 'media') {
          // Record the URL but don't download the whole video/audio here.
          rememberRequest(u, await req.allHeaders().catch(() => req.headers()));
          const k = streamType(u) ? 'stream' : kindOf(u, 'video');
          if (k === 'stream') netStreams.add(u);
          else if (!SEGMENT.test(u)) netItems.push([u, k]);
          return await route.abort('blockedbyclient');
        }
        if (type === 'font') return await route.abort('blockedbyclient');
        return await route.continue();
      } catch {
        try {
          await route.abort();
        } catch {
          /* already handled */
        }
      }
    });

    // Like the stream-detector extension: note every stream the page asks for, by its address,
    // as soon as it is requested (even if the answer then fails or never arrives).
    page.on('request', async (req) => {
      try {
        const rt = req.resourceType();
        if (rt === 'document') {
          if (req.frame() !== page.mainFrame()) frameUrls.add(req.url());
          return;
        }
        const u = req.url();
        if (/^https?:/i.test(u) && streamType(u) && !netStreams.has(u)) {
          netStreams.add(u);
          rememberRequest(u, await req.allHeaders().catch(() => req.headers()));
        }
      } catch {
        /* frame already gone */
      }
    });

    page.on('response', async (res) => {
      try {
        const url = res.url();
        if (!/^https?:/i.test(url) || res.status() >= 400) return;
        const h = res.headers();
        const rt = res.request().resourceType();
        const ct = h['content-type'] || '';
        // A real playlist: ".m3u8"/".mpd"/".f4m"/".ism/manifest" in the address path, or the server
        // says it is one. (Not a player page that merely has ".m3u8" in its query string.)
        let isStream = !!streamType(url) || kindFromContentType(ct) === 'stream';
        // Players load their playlist by script (XHR/fetch), often from an address without
        // ".m3u8" and labelled as plain text or JSON, so look inside those answers too.
        let body = null;
        const scripted = rt === 'xhr' || rt === 'fetch' || rt === 'other';
        if (!isStream && scripted && !/^(image|video|audio|font)\//i.test(ct) && Number(h['content-length'] || 0) < 2_000_000) {
          body = await res.text().catch(() => '');
          if (/^\uFEFF?\s*#EXTM3U/.test(body) || /^\s*(<\?xml[^>]*>\s*)?<MPD[\s>]/i.test(body)) {
            isStream = true;
          } else if (body) {
            // A player API answer listing the stream (e.g. {"sources":[{"file":"…m3u8"}]}).
            const sent = await res.request().allHeaders().catch(() => ({}));
            for (const u of streamUrlsIn(body, url)) {
              if (netStreams.has(u)) continue;
              apiStreams.add(u);
              if (!requestFor(u)) rememberRequest(u, sent);
            }
          }
        }
        if (isStream) {
          netStreams.add(url);
          rememberRequest(url, await res.request().allHeaders().catch(() => ({})));
          body ??= await res.text().catch(() => '');
          // One video often loads several playlists: a master, then its quality versions, separate
          // audio and subtitle playlists, and "I-frame" ones (still frames for seeking). The master
          // lists all of them, so they are hidden and the video is listed once.
          if (body.includes('#EXT-X-STREAM-INF') || body.includes('#EXT-X-MEDIA:')) {
            const add = (u) => {
              try {
                variants.add(new URL(u, url).href);
              } catch {
                /* not an address */
              }
            };
            for (const line of body.split(/\r?\n/)) {
              const l = line.trim();
              if (!l) continue;
              if (!l.startsWith('#')) add(l);
              else if (/^#EXT-X-(MEDIA|I-FRAME-STREAM-INF):/.test(l)) {
                const m = /URI="([^"]+)"/.exec(l);
                if (m) add(m[1]);
              }
            }
          }
          // Playlists that are not the video itself, even when no master was seen.
          if (body.includes('#EXT-X-I-FRAMES-ONLY') || /#EXTINF[^\n]*\n[^#\n]+\.(vtt|webvtt|srt)(\?|\s|$)/i.test(body)) variants.add(url);
          return;
        }
        if (kindOf(url, null) === 'stream') return;
        let kind = kindFromContentType(ct);
        if (!kind && /octet-stream|binary/i.test(ct) && isMediaUrl(url)) kind = kindOf(url, null);
        if (!kind) return;
        if (kind === 'stream') return; // handled above
        const len = Number(h['content-length'] || 0);
        if (kind === 'image' && len && len < 200) return; // tracking pixels
        if (
          (kind === 'video' || kind === 'audio') &&
          (SEGMENT.test(url) || ((rt === 'fetch' || rt === 'xhr') && res.status() !== 200))
        ) {
          return; // piece of a segmented stream
        }
        netItems.push([url, kind]);
        if (kind === 'video' || kind === 'audio') rememberRequest(url, await res.request().allHeaders().catch(() => ({})));
      } catch {
        /* ignore */
      }
    });

    let navError = null;
    try {
      await page.goto(startUrl, {
        waitUntil: 'networkidle',
        timeout: Math.max(5000, Math.min(25000, deadline - Date.now() - 20000)),
      });
    } catch (e) {
      navError = e; // slow pages: keep whatever has loaded so far
    }
    if (page.url() === 'about:blank') throw navError || new Error('The page did not load.');

    // Scroll through the page so lazy-loaded images and videos start loading.
    try {
      await Promise.race([
        page.evaluate(
          () =>
            new Promise((resolve) => {
              let y = 0;
              const step = Math.max(400, Math.floor(window.innerHeight * 0.8));
              const t = setInterval(() => {
                window.scrollBy(0, step);
                y += step;
                if (y >= Math.min(document.documentElement.scrollHeight, 20000)) {
                  clearInterval(t);
                  window.scrollTo(0, 0);
                  resolve();
                }
              }, 250);
            })
        ),
        new Promise((r) => setTimeout(r, 8000)),
      ]);
    } catch {
      /* page navigated away or blocked scripting */
    }

    // Players often request their playlist only once playback starts.
    const gotVideo = () => netStreams.size > 0 || apiStreams.size > 0 || netItems.some(([, k]) => k === 'video');
    const waitForVideo = async (ms) => {
      const until = Math.min(Date.now() + ms, deadline - 15000);
      while (!gotVideo() && Date.now() < until) await sleep(400);
    };
    await startVideos(page);
    await waitForVideo(2500);
    // Not playing yet: click play. The first click on such sites often only dismisses an
    // overlay or opens an ad, so try twice.
    for (let i = 0; i < 2 && !gotVideo(); i++) {
      if (!(await clickToPlay(page))) break;
      await startVideos(page);
      await waitForVideo(i ? 6000 : 4000);
    }
    await sleep(1500); // let the player fetch the rest (variants, audio track)

    // Same address, several videos: click each server / sub-dub / episode button that switches the
    // player in place, and name the streams after the button that brought them.
    const labels = new Map(); // stream or video address -> button label
    let explored = 0;
    let unexplored = 0;
    if (explore) {
      const allFound = () => [
        ...netStreams,
        ...apiStreams,
        ...netItems.filter(([, k]) => k === 'video').map(([u]) => u),
        ...[...frameUrls].map(embedTarget).filter(Boolean),
      ];
      // Its own time on top of the scan's (the page has already been read by now).
      const until = deadline + explore;
      const room = () => until - Date.now() > 15000 && !signal?.aborted;
      let buttons = [];
      try {
        buttons = await page.evaluate(findSourceButtons);
      } catch {
        /* page navigated or blocked scripting */
      }
      if (buttons.length >= 2) {
        const current = buttons.find((b) => b.active);
        if (current) for (const u of allFound()) labels.set(u, current.label);
        for (const b of buttons) {
          if (b === current) continue; // already loaded
          if (!room()) {
            unexplored++;
            continue;
          }
          const before = new Set(allFound());
          const where = page.url().split('#')[0];
          try {
            if (b.select !== undefined) await page.locator(`[data-imadia-sel="${b.select}"]`).first().selectOption(b.value, { timeout: 2500 });
            else await page.locator(`[data-imadia-src="${b.i}"]`).first().click({ timeout: 2500 });
          } catch {
            continue; // covered or gone
          }
          explored++;
          const fresh = () => allFound().filter((u) => !before.has(u));
          const waitFresh = async (ms) => {
            const end = Math.min(Date.now() + ms, until - 15000);
            while (!fresh().length && Date.now() < end) await sleep(300);
          };
          await waitFresh(4000);
          if (!fresh().length) {
            // The new source is loaded but not playing yet.
            await startVideos(page);
            await clickToPlay(page);
            await waitFresh(3500);
          }
          if (fresh().length) await sleep(700); // its quality variants and audio
          for (const u of fresh()) if (!labels.has(u)) labels.set(u, b.label);
          if (page.url().split('#')[0] !== where) break; // it was a link after all: the rest are gone
        }
      }
    }

    const domItems = [];
    for (const frame of page.frames()) {
      try {
        domItems.push(...(await frame.evaluate(collectFromDom)));
      } catch {
        /* cross-process or detached frame */
      }
    }

    // Addresses handed to an embedded player frame (e.g. player.php?url=…m3u8): the stream
    // server expects that player as Referer, so remember it in case the player never got
    // as far as loading the stream itself during the scan.
    for (const f of page.frames()) if (f !== page.mainFrame()) frameUrls.add(f.url());
    for (const frameUrl of frameUrls) {
      let fu;
      try {
        fu = new URL(frameUrl);
      } catch {
        continue;
      }
      if (!/^https?:$/.test(fu.protocol)) continue;
      let text = fu.search;
      try {
        text = decodeURIComponent(text);
      } catch {
        /* keep as is */
      }
      for (const [m] of text.matchAll(/https?:\/\/[^\s&"'<>]+?\.(?:m3u8|mpd)(?:\?[^\s&"'<>]*)?/gi)) {
        if (!requestFor(m)) rememberRequest(m, { referer: `${fu.origin}/`, 'user-agent': ua });
      }
    }

    const html = await page.content();
    const title = await page.title().catch(() => '');
    const finalUrl = page.url();
    const embeds = [...frameUrls].map(embedTarget).filter(Boolean);

    // Frames holding a video player (players from sites yt-dlp may know generically), and DRM use.
    const players = [];
    let drm = null;
    for (const frame of page.frames()) {
      try {
        const r = await frame.evaluate(() => ({ video: !!document.querySelector('video'), drm: window.__mzDrm || null }));
        drm ||= r.drm;
        const u = frame.url();
        if (r.video && frame !== page.mainFrame() && /^https?:/i.test(u) && !embedTarget(u)) players.push(u);
      } catch {
        /* cross-process or detached frame */
      }
    }
    // A master playlist covers its variants: list each video once.
    const streamsOnce = [...netStreams].filter((u) => !variants.has(u));
    const listed = [...apiStreams].filter((u) => !netStreams.has(u) && !variants.has(u));
    return { finalUrl, html, title, domItems, netItems, netStreams: streamsOnce, apiStreams: listed, embeds, players, drm, labels, explored, unexplored };
  } finally {
    signal?.removeEventListener('abort', stop);
    await Promise.race([browser.close().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
  }
}

async function basicScan(startUrl) {
  const page = await safeFetch(startUrl, { accept: 'text/html,application/xhtml+xml', timeout: 20000 });
  if (!page.ok) throw new Error(`The site answered with HTTP ${page.status}.`);
  const type = (page.headers.get('content-type') || '').toLowerCase();
  if (!type.includes('html') && !type.includes('xml')) throw new Error('That address is not a web page.');
  const html = (await page.text()).slice(0, 5_000_000);
  const $ = cheerio.load(html);
  const baseHref = $('base[href]').attr('href');
  const finalUrl = page.url || startUrl;
  const root = baseHref ? new URL(baseHref, finalUrl).href : finalUrl;
  const collector = makeCollector(root);
  extractFromDocument($, collector, html);
  const embeds = iframeEmbeds($, root);
  return {
    collector,
    finalUrl,
    title: $('title').first().text().trim(),
    embeds,
  };
}

// Embedded players written in the HTML, including lazy ones not loaded yet (data-src…).
function iframeEmbeds($, root) {
  const out = [];
  $('iframe').each((_, el) => {
    for (const attr of ['src', 'data-src', 'data-lazy-src', 'data-url']) {
      const v = el.attribs[attr];
      if (!v) continue;
      try {
        const t = embedTarget(new URL(v, root).href);
        if (t) out.push(t);
      } catch {
        /* not an address */
      }
    }
  });
  return out;
}

function embedName(url) {
  const u = new URL(url);
  const site = u.hostname.replace(/^www\./, '');
  const id = u.searchParams.get('v') || u.pathname.split('/').filter(Boolean)[0] || '';
  return `${/youtube/.test(site) ? 'YouTube' : /vimeo/.test(site) ? 'Vimeo' : site} video ${id}`.trim();
}

// Streams the player loaded first (those addresses carry any access tokens), then ones only
// written in the page. Drops written addresses that are a loaded stream minus its token
// (they fail with 403) and player pages that merely mention ".m3u8" in their query.
function rankStreams(all, captured) {
  const key = (u) => {
    try {
      const x = new URL(u);
      return x.origin + x.pathname;
    } catch {
      return u;
    }
  };
  const loadedPaths = new Set([...captured].map(key));
  const written = all.filter((u) => {
    if (captured.has(u)) return false;
    if (loadedPaths.has(key(u))) return false;
    try {
      return !!streamType(u);
    } catch {
      return false;
    }
  });
  return [...all.filter((u) => captured.has(u)), ...written];
}

// Returns { page, title, mode, items, streams: [{url,name,played,label}], dash: [url], embeds: [{url,name,label}],
//           players: [frame url], drm, notes }.
// dash: DASH (.mpd) streams, which only yt-dlp can download. players: frames holding a <video>.
// embeds: videos in embedded players of sites yt-dlp handles (YouTube, Vimeo…), as normal addresses.
// `signal` (optional) cancels the scan, e.g. when the user cancels the download it is for.
// `explore` (ms): also click the page's server / episode buttons, for up to this much extra time, to
// find every video it can play (the Find media scan); each stream then has a `label`, the button's text.
export async function scanPage(start, deadline = Date.now() + cfg.scanBudgetMs, signal = undefined, { explore = 0 } = {}) {
  // An address that is itself a stream or a media file has no page to open: list it as it is.
  const self = await probeUrl(start, requestFor(start) || undefined, signal).catch(() => null);
  if (signal?.aborted) throw new Error('Cancelled.');
  if (self?.type && self.type !== 'page') {
    const url = start;
    const one = { page: url, title: nameOf(url), mode: 'direct', items: [], streams: [], dash: [], embeds: [], players: [], drm: null, notes: [] };
    if (self.type === 'hls') one.streams = [{ url, name: nameOf(url), played: false }];
    else if (self.type === 'video' || self.type === 'audio') one.items = [{ url, kind: self.type, name: nameOf(url) }];
    else one.dash = [url];
    return one;
  }
  const notes = [];
  let mode = 'browser';
  let captured = new Set(); // streams the page's player actually loaded
  let fromApi = new Set(); // streams listed in the player's API answers
  let collector;
  let pageUrl = start;
  let title = '';
  let embedUrls = [];
  let players = [];
  let drm = null;
  let labels = new Map();

  await acquire();
  try {
    try {
      const r = await renderPage(start, deadline, signal, explore);
      pageUrl = r.finalUrl;
      title = r.title;
      collector = makeCollector(r.finalUrl);
      r.domItems.forEach(([u, k]) => collector.add(u, k)); // live DOM first: best kind hints
      const $page = cheerio.load(r.html);
      extractFromDocument($page, collector, r.html);
      r.netItems.forEach(([u, k]) => collector.add(u, k));
      r.netStreams.forEach((u) => collector.addStream(u));
      // Streams named in the player's API answers carry fresh tokens too: rank them like loaded ones.
      r.apiStreams.forEach((u) => collector.addStream(u));
      captured = new Set(r.netStreams);
      fromApi = new Set(r.apiStreams);
      embedUrls = [...r.embeds, ...iframeEmbeds($page, r.finalUrl)];
      players = r.players;
      drm = r.drm;
      labels = r.labels;
      if (r.explored) notes.push(`Clicked ${r.explored} server or episode button${r.explored === 1 ? '' : 's'} on the page to find the videos each one plays.`);
      if (r.unexplored) notes.push(`${r.unexplored} more button${r.unexplored === 1 ? ' was' : 's were'} not tried (out of time). If the video you want is missing, use "Pick in a window".`);
    } catch (browserErr) {
      if (signal?.aborted) throw new Error('Cancelled.'); // not a reason for the basic scan
      console.error('Browser scan failed:', browserErr);
      try {
        const b = await basicScan(start);
        collector = b.collector;
        pageUrl = b.finalUrl;
        title = b.title;
        embedUrls = b.embeds;
        mode = 'basic';
        notes.push(
          installing
            ? 'The page scanner is still being set up (a one-time download), so this was a basic scan. Try again in a minute for a full scan.'
            : 'The browser scanner could not run, so this was a basic scan. It misses media that scripts load after the page opens. Installing Google Chrome usually fixes this.'
        );
      } catch (err) {
        const e = new Error(
          err?.name === 'TimeoutError' ? 'The site took too long to respond.' : err?.message || 'Scan failed.'
        );
        e.status = 502;
        throw e;
      }
    }
  } finally {
    release();
  }

  let items = collector.items();
  if (items.length > MAX_ITEMS) {
    items = items.slice(0, MAX_ITEMS);
    notes.push(`Showing the first ${MAX_ITEMS} files found.`);
  }
  // DASH, HDS and Smooth Streaming: only yt-dlp reads those.
  const isDash = (u) => ['dash', 'hds', 'mss'].includes(streamType(u));
  const allStreams = rankStreams(collector.streams(), new Set([...captured, ...fromApi]));
  const streams = allStreams
    .filter((u) => !isDash(u))
    .slice(0, labels.size ? 24 : 12)
    .map((u) => ({ url: u, name: nameOf(u), played: captured.has(u), ...(labels.has(u) ? { label: labels.get(u) } : {}) }));
  const dash = allStreams.filter(isDash).slice(0, 4);
  if (!streams.length && collector.blobMedia()) {
    notes.push(
      'This page plays video through an in-page player that does not expose a file or playlist address. Try the "yt-dlp" method with the page address.'
    );
  }
  const embeds = [...new Set(embedUrls)].slice(0, labels.size ? 14 : 6).map((url) => ({ url, name: embedName(url), ...(labels.has(url) ? { label: labels.get(url) } : {}) }));
  for (const it of items) if (labels.has(it.url)) it.label = labels.get(it.url);
  const nothing = !streams.length && !dash.length && !embeds.length && !items.some((i) => i.kind === 'video');
  if (drm && nothing) {
    notes.push('This page plays DRM-protected video (encrypted for licensed players only), which cannot be downloaded.');
  }
  return { page: pageUrl, title, mode, items, streams, dash, embeds, players: [...new Set(players)].slice(0, 4), drm, notes };
}
