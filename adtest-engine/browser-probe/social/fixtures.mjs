// Controlled social-origin fixtures (port 8793). Every page is labelled SIMULATED.
import http from 'node:http';
import { PROFILES, SITE, hrefFor } from './profiles.mjs';
const PORT = +process.env.SOCIAL_PORT || 8793;
const banner = '<div style="background:#fff3cd;padding:6px;font:12px system-ui">SIMULATED JOURNEY — AdTest controlled fixture, not a platform page</div>';
const shell = (title, body) => `<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:16px system-ui;margin:0;padding:12px}.card{border:1px solid #ddd;border-radius:8px;padding:12px;margin:10px 0}.cta{display:inline-block;padding:10px 14px;background:#2b5bd7;color:#fff;border-radius:6px;text-decoration:none;margin:6px 0}button{font:inherit;padding:8px 12px;margin:6px 0}.hidden{display:none}</style></head>
<body>${banner}${body}<script>
document.cookie='sim_session=1; path=/; SameSite=Lax';
if(!document.cookie.includes('sim_visitor=')) document.cookie='sim_visitor=1; path=/; max-age=86400; SameSite=Lax';
document.querySelectorAll('[data-toggle]').forEach(b=>b.addEventListener('click',()=>{const t=document.getElementById(b.dataset.toggle);t.classList.toggle('hidden');}));
</script></body></html>`;
const P = PROFILES, link = k => `<a class="cta" href="${hrefFor(P[k])}">${P[k].cta}</a>`;
const routes = {
  '/social/facebook': ['Social feed fixture', `<div class=card><b>Feed post</b><p>Sample post text for a controlled test.</p>${link('facebook')}</div>`],
  '/social/blogspot': ['Blog teaser fixture', `<div class=card><h2>Sample article</h2><p>Teaser text…</p><a class=cta href="/social/blogspot/article">Read the full article</a></div>`],
  '/social/blogspot/article': ['Blog article fixture', `<div class=card><h2>Sample article (full)</h2><p>Full article text for a controlled test.</p>${link('blogspot')}</div>`],
  '/social/youtube': ['Video page fixture', `<div class=card><b>Sample video</b><p>Description preview…</p><button data-toggle=desc>Show more</button>
    <div id=desc class=hidden><p>Full description for a controlled test.</p>${link('youtube')}</div></div>`],
  '/social/reddit': ['Community thread fixture', `<div class=card><b>Sample thread</b><p>Post body for a controlled test.</p><button data-toggle=cmt>Comments (12)</button>
    <div id=cmt class=hidden><p>Comment: useful resource.</p>${link('reddit')}</div></div>`],
};
http.createServer((req, res) => {
  const u = new URL(req.url, SITE); const r = routes[u.pathname];
  if (!r) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(shell(r[0], r[1]));
}).listen(PORT, () => console.log(`social fixtures on ${SITE}`));
