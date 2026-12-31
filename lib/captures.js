// "Pick in a window" (desktop app): the page opens in a real browser window, the user clicks the
// server / episode they want and plays it, and every stream it loads is caught here, named after
// the button clicked just before. The app's page lists them as they arrive (GET /api/captures).
// The desktop app registers the window opener; without one (server or Docker) the feature is off.

const MAX = 60;
let opener = null; // (url) => void, set by the desktop app
let isOpen = () => false;
let seq = 0;
const list = []; // { id, url, kind, page, title, label, at }
const hidden = new Set(); // quality variants and audio playlists of a caught master playlist

export function setBrowseWindow({ open, opened }) {
  opener = open;
  isOpen = opened;
}

export const browseAvailable = () => !!opener;

export function openBrowse(url) {
  if (!opener) throw new Error('Pick in a window only works in the desktop app.');
  opener(url);
}

// Adds a stream or video the window loaded (once per address). Returns the new entry, or null.
export function addCapture({ url, kind, page, title, label }) {
  if (hidden.has(url) || list.some((c) => c.url === url)) return null;
  const c = {
    id: ++seq,
    url,
    kind,
    page: page || '',
    title: String(title || '').slice(0, 200),
    label: String(label || '').slice(0, 60),
    at: Date.now(),
  };
  list.push(c);
  if (list.length > MAX) list.shift();
  return c;
}

// A master playlist was caught: the playlists it lists are part of the same video.
export function hideVariants(urls) {
  for (const u of urls) {
    hidden.add(u);
    if (hidden.size > 2000) hidden.delete(hidden.values().next().value);
  }
}

export function listCaptures(since = 0) {
  return {
    available: !!opener,
    open: isOpen(),
    captures: list.filter((c) => c.id > since && !hidden.has(c.url)),
    // Entries listed earlier that turned out to be a variant of a master: the page removes them.
    hidden: list.filter((c) => hidden.has(c.url)).map((c) => c.id),
  };
}

export function clearCaptures() {
  list.length = 0;
}
