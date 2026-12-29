import { once } from 'node:events';
import { createServer } from 'node:http';

function inputValue(value) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

function editor(profile, fullWrite, version) {
  return `
    <label>Name <input name="name" value="${inputValue(profile.name)}"></label>
    <label>City <input name="city" value="${inputValue(profile.city)}"></label>
    <button>Save</button>
    <p role="status"></p>
    <script>
      document.querySelector('button').onclick = async () => {
        const full = ${fullWrite} || location.search === '?full';
        const split = location.search === '?split';
        const edits = {};
        for (const input of document.querySelectorAll('input')) {
          if (full || split || input.value !== input.defaultValue) edits[input.name] = input.value;
        }
        const send = (data) => fetch('/profile', {
          method: full ? 'PUT' : 'PATCH',
          headers: { 'Content-Type': 'application/json', ${version === undefined ? '' : `'If-Match': '"${version}"'`} },
          body: JSON.stringify(data),
        });
        if (split) {
          const first = await send({ city: edits.city });
          if (!first.ok) return;
        }
        const response = await send(split ? { name: edits.name } : edits);
        await response.json();
        if (response.ok) document.querySelector('p').textContent = 'Profile saved';
      };
    </script>`;
}

export async function startProfile(outcome = 'save') {
  const profile = { name: 'Lee', city: 'London' };
  const writes = [];
  let version = 0;
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (outcome === 'worker' && req.url === '/worker.js') {
      res.setHeader('Content-Type', 'application/javascript');
      return res.end(`
        self.addEventListener('activate', e => e.waitUntil(clients.claim()));
        self.addEventListener('fetch', e => {
          if (e.request.method === 'PUT') e.respondWith(fetch(e.request));
        });
      `);
    }
    if (req.url === '/' || req.url === '/?full' || req.url === '/?split') {
      if (outcome === 'cookie') res.setHeader('Set-Cookie', 'fixture=ready; Path=/');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(
        editor(
          profile,
          ['full', 'worker', 'stream'].includes(outcome),
          outcome === 'conflict' ? version : undefined,
        ),
      );
    }
    if (req.url !== '/profile') return res.writeHead(404).end();
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') return res.end(JSON.stringify(profile));

    if (req.method !== 'PUT' && req.method !== 'PATCH') return res.writeHead(405).end();
    if (req.headers['content-type'] !== 'application/json') return res.writeHead(415).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    let edits;
    try {
      edits = JSON.parse(body);
    } catch {
      return res.writeHead(400).end();
    }
    if (!edits || typeof edits !== 'object' || Array.isArray(edits)) {
      return res.writeHead(400).end();
    }
    for (const [key, value] of Object.entries(edits)) {
      if (!Object.hasOwn(profile, key) || typeof value !== 'string') {
        return res.writeHead(400).end();
      }
    }
    writes.push({ ...edits });
    if (outcome === 'reject') return res.end(JSON.stringify({ error: 'Invalid profile' }));
    if (outcome === 'name only') delete edits.city;
    if (outcome === 'conflict' && req.headers['if-match'] !== `"${version}"`)
      return res.writeHead(412).end('{}');
    version++;
    Object.assign(profile, edits);
    if (outcome === 'no reply' && writes.length > 1) return;
    res.end(JSON.stringify(outcome === 'stream' ? profile : { ok: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    baseURL: 'http://127.0.0.1:' + server.address().port,
    writes,
    close: () => server.close(),
  };
}
