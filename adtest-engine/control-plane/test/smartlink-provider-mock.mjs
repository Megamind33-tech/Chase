// Controlled smartlink provider for acceptance tests. 127.0.0.1 and localhost are used as two
// distinct "domains". State can be flipped to simulate destination rotation, slowness and outages.
import http from 'node:http';
const PORT = 8791, A = `http://127.0.0.1:${PORT}`, B = `http://localhost:${PORT}`;
const state = { rotated: false, slow: false, outage: false };
const hits = []; // [method, path, ua]
const html = (title, body = '') => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const redirect = (res, code, to) => { res.writeHead(code, { location: to }); res.end(); };
const page = (res, code, title, body) => { res.writeHead(code, { 'content-type': 'text/html' }); res.end(html(title, body)); };

http.createServer((req, res) => {
  const u = new URL(req.url, A); hits.push([req.method, u.pathname, req.headers['user-agent']]);
  const go = () => {
    switch (u.pathname) {
      case '/robots.txt': res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('User-agent: *\nDisallow: /private/\n');
      case '/__state': Object.assign(state, Object.fromEntries([...u.searchParams].map(([k, v]) => [k, v === '1']))); return page(res, 200, 'state', JSON.stringify(state));
      case '/__hits': res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(hits));
      // smartlinks
      case '/sl/good': return redirect(res, 302, `${A}/trk/a`);
      case '/trk/a': return redirect(res, 301, `${A}/land/app`);
      case '/sl/rot': return redirect(res, 302, state.rotated ? `${B}/land/parked` : `${A}/land/sweeps`);
      case '/sl/broken': return redirect(res, 302, `${A}/land/missing`);
      case '/sl/loop': return redirect(res, 302, `${A}/sl/loop2`);
      case '/sl/loop2': return redirect(res, 302, `${A}/sl/loop`);
      case '/sl/meta': return page(res, 200, 'Redirecting', `<meta http-equiv="refresh" content="0;url=${A}/land/app">`);
      case '/sl/js': return page(res, 200, 'Wait', '<script>window.location.href="/land/app"</script>');
      case '/sl/slow': return setTimeout(() => redirect(res, 302, `${A}/land/app`), 0);
      case '/sl/out1': case '/sl/out2': return state.outage ? page(res, 503, 'down') : redirect(res, 302, `${A}/land/app`);
      case '/private/sl': return redirect(res, 302, `${A}/land/app`);
      // landing pages
      case '/land/app': return page(res, 200, 'Best VPN app', '<h1>Download now — free VPN</h1><button>Install</button><img src="/should-not-load.png">');
      case '/land/sweeps': return page(res, 200, 'Congratulations', "<h1>You've won! Claim your prize</h1><form action='/submit'><input></form>");
      case '/land/parked': return page(res, 200, 'example', 'This domain is for sale. Buy this domain today.');
    }
    page(res, 404, 'Not found');
  };
  const delay = state.slow && u.pathname === '/sl/slow' ? 3000 : 0;
  setTimeout(go, delay);
}).listen(PORT, () => console.log(`smartlink provider mock on ${A}`));
