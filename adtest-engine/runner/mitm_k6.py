"""Passive k6 traffic logger. No request/response mutation; HAR is produced by mitmproxy's savehar addon."""
import json
from mitmproxy import ctx

class K6FlowLogger:
    def load(self, loader):
        loader.add_option("adtest_log", str, "", "JSONL path for AdTest k6 flow diagnostics")

    def response(self, flow):
        path = ctx.options.adtest_log
        if not path:
            return
        request = flow.request
        response = flow.response
        row = {
            "method": request.method,
            "url": request.pretty_url,
            "host": request.pretty_host,
            "status": response.status_code if response else None,
            "content_type": response.headers.get("content-type", "") if response else "",
            "elapsed_ms": round((flow.response.timestamp_end - flow.request.timestamp_start) * 1000, 2)
                if response and flow.response.timestamp_end and flow.request.timestamp_start else None,
        }
        with open(path, "a", encoding="utf-8") as output:
            output.write(json.dumps(row, separators=(",", ":")) + "\\n")

addons = [K6FlowLogger()]
