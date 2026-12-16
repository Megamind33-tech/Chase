"""AdTest mitmproxy addon (used with mitmproxy's built-in `savehar` addon, not a replacement).

- Labels every request as automated: adds `X-AdTest-Synthetic: browser-probe` (nothing is hidden).
- Records a compact JSONL flow log: timing, status, redirect target, Set-Cookie names.
- Enforces the no-monetizable-activity policy: requests for third-party sub-resources
  (anything that is not a top-level document on the redirect chain) and known ad/beacon
  hosts are answered locally with 204 and never reach the network. The block is recorded.

Options:  --set adtest_log=flows.jsonl  --set adtest_strict=true
"""
import json, re, time
from mitmproxy import ctx, http

AD_HOSTS = re.compile(
    r"(^|\.)(doubleclick\.net|googlesyndication\.com|googleadservices\.com|adservice\.google\.[a-z.]+|"
    r"google-analytics\.com|googletagmanager\.com|facebook\.net|connect\.facebook\.net|adnxs\.com|"
    r"criteo\.(com|net)|taboola\.com|outbrain\.com|pubmatic\.com|rubiconproject\.com|amazon-adsystem\.com|"
    r"monetag\.com|propellerads\.com|ezoic\.net|ezojs\.com|a-ads\.com|popads\.net|adsterra\.com)$")


class AdTest:
    def __init__(self):
        self.fh = None
        self.chain_hosts: set[str] = set()

    def load(self, loader):
        loader.add_option("adtest_log", str, "flows.jsonl", "JSONL flow log path")
        loader.add_option("adtest_strict", bool, True, "block third-party sub-resources")

    def running(self):
        self.fh = open(ctx.options.adtest_log, "a", buffering=1)

    def _write(self, rec):
        if self.fh:
            self.fh.write(json.dumps(rec) + "\n")

    def request(self, flow: http.HTTPFlow):
        req = flow.request
        req.headers["X-AdTest-Synthetic"] = "browser-probe"
        dest = req.headers.get("sec-fetch-dest", "")
        host = req.pretty_host
        # Only top-level document navigations (the smartlink's own redirect hops) are exempt.
        # Ad iframes are sub-frames and are subject to the same rules as any sub-resource.
        top = dest == "document" or (not dest and req.headers.get("sec-fetch-mode") == "navigate")
        if top:
            self.chain_hosts.add(host)
        reason = None
        if not top and AD_HOSTS.search(host):
            reason = "ad_or_beacon_host"
        elif ctx.options.adtest_strict and not top and host not in self.chain_hosts:
            reason = "third_party_subresource"
        if reason:
            flow.response = http.Response.make(204, b"", {"X-AdTest-Blocked": reason})
            self._write({"t": time.time(), "url": req.pretty_url, "host": host, "dest": dest, "blocked": reason})

    def response(self, flow: http.HTTPFlow):
        if flow.response.headers.get("X-AdTest-Blocked"):
            return
        r, q = flow.response, flow.request
        ts = flow.request.timestamp_start
        self._write({
            "t": ts, "url": q.pretty_url, "host": q.pretty_host, "method": q.method,
            "dest": q.headers.get("sec-fetch-dest", ""), "status": r.status_code,
            "location": r.headers.get("location"),
            "set_cookies": [c.split("=", 1)[0] for c in r.headers.get_all("set-cookie")],
            "ttfb_ms": round(((r.timestamp_start or ts) - ts) * 1000, 1),
            "total_ms": round(((r.timestamp_end or ts) - ts) * 1000, 1),
            "bytes": len(r.raw_content or b""),
            "server_tls": bool(flow.server_conn and flow.server_conn.tls_established),
        })

    def error(self, flow: http.HTTPFlow):
        self._write({"t": time.time(), "url": flow.request.pretty_url, "host": flow.request.pretty_host,
                     "error": str(flow.error)})

    def done(self):
        if self.fh:
            self.fh.close()


addons = [AdTest()]
