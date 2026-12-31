import { assertPublicUrl } from '../lib/net.js';
import { browseAvailable, clearCaptures, listCaptures, openBrowse } from '../lib/captures.js';

// GET /api/captures?since=<id>  ->  { available, open, captures: [...], hidden: [id] }
export async function capturesGet(req, res) {
  const since = Number(req.query.since) || 0;
  res.setHeader('Cache-Control', 'no-store');
  return res.json(listCaptures(since));
}

// DELETE /api/captures  ->  forget the list
export async function capturesDelete(_req, res) {
  clearCaptures();
  return res.json(listCaptures());
}

// POST /api/browse { url }  ->  opens the page in the pick window (desktop app only)
export async function browseOpen(req, res) {
  if (!browseAvailable()) return res.status(501).json({ error: 'Pick in a window only works in the desktop app.' });
  const raw = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  let url;
  try {
    url = (await assertPublicUrl(raw)).href;
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  openBrowse(url);
  return res.json({ ok: true });
}
