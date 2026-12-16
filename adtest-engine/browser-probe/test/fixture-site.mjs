// Controlled smartlink fixture: HTTP redirects, a JS redirect, cookies (first/third party),
// web storage, a consent banner with a TCF stub, and third-party ad tags that MUST be blocked.
import http from 'node:http';
const PORT = +process.env.PORT || 8792, A = `http://127.0.0.1:${PORT}`, B = `http://localhost:${PORT}`;
const hits = []; let rotated = false;
const html = (b, head = '') => `<!doctype html><html><head><title>Offer</title>${head}</head><body>${b}</body></html>`;
http.createServer((req, res) => {
  const u = new URL(req.url, A); hits.push({ host: req.headers.host, path: u.pathname, ua: req.headers['user-agent'], synthetic: req.headers['x-adtest-synthetic'] ?? null });
  const send = (code, body, h = {}) => { res.writeHead(code, { 'content-type': 'text/html', ...h }); res.end(body); };
  switch (u.pathname) {
    case '/__hits': return send(200, JSON.stringify(hits), { 'content-type': 'application/json' });
    case '/__rotate': rotated = true; return send(200, 'ok');
    case '/robots.txt': return send(200, 'User-agent: *\nDisallow: /private/\n', { 'content-type': 'text/plain' });
    case '/sl/abc': return send(302, '', { location: `${A}/trk?c=1`, 'set-cookie': 'sl_click=1; Path=/; HttpOnly' });
    case '/trk': return send(302, '', { location: rotated ? `${A}/landing2` : `${B}/gate` });
    case '/gate': return send(200, html('<p>Loading…</p><script>localStorage.setItem("gate_seen","1");setTimeout(()=>location.href="/landing",300)</script>'));
    case '/landing': return send(200, html(`<div id="cookie-consent-banner" style="height:80px">We use cookies <button>Accept</button></div>
      <h1>Download the app</h1><img src="/hero.png"><img src="${A}/pixel.gif">
      <script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script>
      <iframe src="https://googleads.g.doubleclick.net/pagead/ads?x=1" width=300 height=250></iframe>
      <script>sessionStorage.setItem("sess","x");document.cookie="fp_pref=1;path=/";window.__tcfapi=function(){};</script>`,
      ''), { 'set-cookie': ['landing_sid=abc; Path=/; SameSite=Lax', 'tracking=1; Path=/; Max-Age=3600'] });
    case '/landing2': return send(200, html('<h1>New destination</h1>'));
    case '/hero.png': return send(200, 'png', { 'content-type': 'image/png' });
    case '/pixel.gif': return send(200, 'gif', { 'content-type': 'image/gif', 'set-cookie': 'tp_id=zzz; Path=/' });
    case '/blog': return send(200, html(`<a href="/about">About</a> <a href="${A}/sl/abc">Get the app</a> <a href="${A}/sl/dead">Old offer</a>
      <a href="/private/members">Members</a> <a href="https://example.org/partner">Partner</a>`));
    case '/about': return send(200, html(`<a href="/blog">Blog</a> <a href="${A}/sl/abc?sub=about">App</a>`));
    case '/private/members': return send(200, html(`<a href="${A}/sl/secret">secret</a>`));
    case '/sl/attr': return send(302, '', { location: `${A}/trk-attr${u.search}` });
    case '/trk-attr': return send(302, '', { location: `${B}/landing${u.search}` });
    case '/sl/dead': return send(302, '', { location: `${B}/gone` });
  }
  send(404, html('not found'));
}).listen(PORT, () => console.log(`fixture on ${A}`));
