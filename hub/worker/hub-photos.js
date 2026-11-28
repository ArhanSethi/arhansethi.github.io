// hub-photos: a Cloudflare Worker that stores photos for the /hub display.
//
// Routes
//   GET    /photos       List every photo, newest first. Public, so the Echo can read it.
//   GET    /photo/:id    The image itself.
//   POST   /upload       Add a photo. Needs the upload or admin key in the X-Key header.
//   DELETE /photo/:id    Remove a photo. Needs the admin key.
//
// Bindings: PHOTOS (a KV namespace), and the secrets UPLOAD_KEY and ADMIN_KEY.
// The keys are never stored in this repository.

const MAX_BYTES = 15 * 1024 * 1024;
const TYPES = /^image\/(jpeg|png|webp)$/;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Key, X-From',
  'Access-Control-Max-Age': '86400',
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json', ...extra } });
}

// Compare keys in constant time so response timing doesn't leak them.
function keyMatches(given, expected) {
  if (!given || !expected) return false;
  const a = new TextEncoder().encode(given), b = new TextEncoder().encode(expected);
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

async function listPhotos(env, origin) {
  const out = [];
  let cursor;
  do {
    const page = await env.PHOTOS.list({ prefix: 'p:', cursor });
    for (const k of page.keys) {
      const m = k.metadata || {};
      out.push({ id: k.name.slice(2), url: origin + '/photo/' + k.name.slice(2), at: m.at || 0, from: m.from || '' });
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return out.sort((x, y) => y.at - x.at);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

    if (req.method === 'GET' && path === '/photos') {
      return json(await listPhotos(env, url.origin), 200, { 'Cache-Control': 'no-store' });
    }

    if (req.method === 'GET' && path.startsWith('/photo/')) {
      const { value, metadata } = await env.PHOTOS.getWithMetadata('p:' + path.slice(7), { type: 'stream' });
      if (!value) return json({ error: 'not_found' }, 404);
      return new Response(value, { headers: { ...CORS, 'Content-Type': (metadata && metadata.type) || 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' } });
    }

    if (req.method === 'POST' && path === '/upload') {
      const key = req.headers.get('X-Key');
      if (!keyMatches(key, env.UPLOAD_KEY) && !keyMatches(key, env.ADMIN_KEY)) return json({ error: 'bad_key' }, 401);
      const type = (req.headers.get('Content-Type') || '').split(';')[0].trim();
      if (!TYPES.test(type)) return json({ error: 'not_an_image' }, 415);
      const body = await req.arrayBuffer();
      if (!body.byteLength || body.byteLength > MAX_BYTES) return json({ error: 'too_large' }, 413);
      const at = Date.now();
      const id = at.toString(36) + '-' + crypto.randomUUID().slice(0, 8);
      const from = (req.headers.get('X-From') || '').replace(/[^\p{L}\p{N} .'-]/gu, '').slice(0, 40);
      await env.PHOTOS.put('p:' + id, body, { metadata: { type, at, from } });
      return json({ id, url: url.origin + '/photo/' + id }, 201);
    }

    if (req.method === 'DELETE' && path.startsWith('/photo/')) {
      if (!keyMatches(req.headers.get('X-Key'), env.ADMIN_KEY)) return json({ error: 'bad_key' }, 401);
      await env.PHOTOS.delete('p:' + path.slice(7));
      return json({ deleted: path.slice(7) });
    }

    return json({ error: 'not_found' }, 404);
  },
};
