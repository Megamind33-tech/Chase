// Controlled lab website. Hosts placeholder ad slots and a LAB ad tag that never contacts
// a real ad network. Supports injected latency and errors for test scenarios.
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
const root = path.join(path.dirname(new URL(import.meta.url).pathname), 'public');
const PORT = +process.env.PORT || 8788;
const TOKEN = process.env.VERIFY_TOKEN || '';
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.txt': 'text/plain' };
let served = 0;
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); served++;
  const latency = Math.min(+u.searchParams.get('latency') || 0, 5000);
  const failRate = +u.searchParams.get('fail_rate') || 0;
  setTimeout(() => {
    if (u.pathname === '/.well-known/adtest-verify.txt') { res.writeHead(TOKEN ? 200 : 404, { 'content-type': 'text/plain' }); return res.end(TOKEN); }
    if (u.pathname === '/__stats') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ served })); }
    if (failRate && Math.random() < failRate) { res.writeHead(503); return res.end('injected failure'); }
    let f = path.normalize(path.join(root, u.pathname === '/' ? 'index.html' : u.pathname));
    if (!f.startsWith(root)) { res.writeHead(403); return res.end(); }
    if (!path.extname(f)) f += '.html';
    fs.readFile(f, (e, d) => { if (e) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' }); res.end(d); });
  }, latency);
}).listen(PORT, () => console.log(`lab site on http://127.0.0.1:${PORT}`));
