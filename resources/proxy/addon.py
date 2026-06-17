"""
AYA Inspector mitmproxy addon.

mitmdump invokes this script via `-s addon.py`. Two side-effects per HTTP
flow:

  1. The request and response bodies are written to disk under
     `<bodies_dir>/<flow.id>.req` and `<flow.id>.res` so the Electron main
     process can later return them base64-encoded without bloating the
     event stream.

  2. A summary JSON record is emitted to stdout, one record per line
     (JSON Lines). The Electron side reads stdout linewise. Two record
     kinds are emitted:

       * `{"kind": "request", ...}`  — emitted in `request()` so the UI
         can show in-flight requests immediately. Bodies may still be
         empty here because mitmproxy fires `request()` once the request
         headers + body are received from the client but before the
         server has replied.
       * `{"kind": "response", ...}` — emitted in `response()` once the
         flow is complete, with response status, headers, body ref, and
         a `durationMs` measurement.

  3. `tls_failed` flows also produce a `kind: "response"` record with
     `tlsPinningSuspected: True` and no body refs, so the UI surfaces the
     pin without us guessing the cause.

The addon is intentionally tolerant of mitmproxy version differences in
the flow attribute names (timestamps in particular changed between v9 and
v11). Anything that fails to extract falls back to a sensible default
rather than crashing the proxy.
"""

from __future__ import annotations

import json
import os
import sys
import time
import typing as t

from mitmproxy import http  # type: ignore[import-not-found]
from mitmproxy import ctx  # type: ignore[import-not-found]


def _bodies_dir() -> str:
    """The mitmproxy host gives us a confdir via `--set confdir=...`. We
    keep request/response bodies in a sibling `bodies/` dir so they stay
    out of mitmproxy's own state files (CA cert, etc.).
    """
    confdir = getattr(ctx.options, "confdir", None) or os.path.expanduser(
        "~/.mitmproxy"
    )
    bd = os.path.join(confdir, "bodies")
    os.makedirs(bd, exist_ok=True)
    return bd


def _emit(record: t.Dict[str, t.Any]) -> None:
    """Write a single JSON Lines record to stdout. We flush explicitly
    because the Electron parent reads stdout linewise and would otherwise
    miss early flows during a high-throughput burst before Python's
    line-buffer fills.
    """
    try:
        sys.stdout.write(json.dumps(record, default=str) + "\n")
        sys.stdout.flush()
    except Exception as e:  # pragma: no cover — stdout broken
        ctx.log.warn(f"aya: emit failed: {e}")


def _headers_to_pairs(
    headers: "http.Headers",
) -> t.List[t.Tuple[str, str]]:
    """Headers as a list of `[name, value]` pairs. Preserves order +
    duplicates (Set-Cookie, Vary, etc. can repeat) — a flat list is the
    only shape that survives JSON round-tripping with that intact.
    """
    out: t.List[t.Tuple[str, str]] = []
    for name, value in headers.items(multi=True):
        out.append((str(name), str(value)))
    return out


def _safe_write(path: str, content: bytes) -> int:
    """Write `content` to `path` atomically(-ish). Returns the byte
    count actually written; 0 on failure (we never raise — a failed body
    write must not kill the flow).
    """
    try:
        with open(path, "wb") as f:
            f.write(content)
        return len(content)
    except Exception as e:
        ctx.log.warn(f"aya: failed to write body {path}: {e}")
        return 0


def _flow_id(flow: "http.HTTPFlow") -> str:
    return getattr(flow, "id", None) or "flow-" + str(int(time.time() * 1000))


def _request_summary(flow: "http.HTTPFlow") -> t.Dict[str, t.Any]:
    req = flow.request
    return {
        "kind": "request",
        "id": _flow_id(flow),
        "ts": int((req.timestamp_start or time.time()) * 1000),
        "method": req.method,
        "scheme": req.scheme,
        "host": req.host,
        "port": int(req.port or 0),
        # `path` already includes the query string in mitmproxy.
        "path": req.path,
        "reqHeaders": _headers_to_pairs(req.headers),
        "reqBodyBytes": len(req.raw_content or b""),
    }


def _response_summary(flow: "http.HTTPFlow", body_dir: str) -> t.Dict[str, t.Any]:
    req = flow.request
    res = flow.response

    fid = _flow_id(flow)
    req_path = os.path.join(body_dir, f"{fid}.req")
    res_path = os.path.join(body_dir, f"{fid}.res")

    req_bytes = _safe_write(req_path, req.raw_content or b"")
    res_bytes = _safe_write(res_path, res.raw_content or b"") if res else 0

    start = req.timestamp_start or 0
    end = (res.timestamp_end if res else None) or 0
    duration_ms = int(max(0, (end - start) * 1000)) if start and end else None

    out: t.Dict[str, t.Any] = {
        "kind": "response",
        "id": fid,
        "ts": int((start or time.time()) * 1000),
        "method": req.method,
        "scheme": req.scheme,
        "host": req.host,
        "port": int(req.port or 0),
        "path": req.path,
        "reqHeaders": _headers_to_pairs(req.headers),
        "reqBodyRef": req_path if req_bytes > 0 else None,
        "reqBodyBytes": req_bytes,
    }

    if res is not None:
        out.update(
            {
                "resStatus": res.status_code,
                "resHeaders": _headers_to_pairs(res.headers),
                "resBodyRef": res_path if res_bytes > 0 else None,
                "resBodyBytes": res_bytes,
            }
        )
    if duration_ms is not None:
        out["durationMs"] = duration_ms
    return out


# -- mitmproxy hooks ---------------------------------------------------------


def request(flow: "http.HTTPFlow") -> None:
    """Fires after the client request is fully received. We emit a
    request-only summary so the UI shows in-flight rows; the response
    counterpart is emitted in `response()` (or `error()` for failures).
    """
    try:
        _emit(_request_summary(flow))
    except Exception as e:
        ctx.log.warn(f"aya: request emit failed: {e}")


def response(flow: "http.HTTPFlow") -> None:
    try:
        body_dir = _bodies_dir()
        _emit(_response_summary(flow, body_dir))
    except Exception as e:
        ctx.log.warn(f"aya: response emit failed: {e}")


def error(flow: "http.HTTPFlow") -> None:
    """Fired on transport errors. We surface them as `response` records
    with `tlsPinningSuspected=True` when the error message points at TLS,
    so the UI can render a row with the hint.
    """
    try:
        err = getattr(flow, "error", None)
        msg = str(getattr(err, "msg", "") or err or "")
        tls = "tls" in msg.lower() or "certificate" in msg.lower() or "ssl" in msg.lower()
        body_dir = _bodies_dir()
        summary = _response_summary(flow, body_dir)
        summary["tlsPinningSuspected"] = bool(tls)
        # If mitm never got a response, drop refs so the consumer doesn't
        # try to read empty files.
        if not summary.get("resBodyBytes"):
            summary.pop("resBodyRef", None)
        _emit(summary)
    except Exception as e:
        ctx.log.warn(f"aya: error emit failed: {e}")


def tls_failed_client(data: t.Any) -> None:  # mitmproxy >=10
    """TLS handshake failed on the client side. The flow may have no
    request yet, so we just emit a minimal record carrying whatever the
    handler exposes. Acceptable for the UI: it surfaces a row with
    `tlsPinningSuspected=True` and no detail.
    """
    try:
        host = getattr(getattr(data, "context", None), "host", None) or ""
        port = int(getattr(getattr(data, "context", None), "port", 0) or 0)
        _emit(
            {
                "kind": "response",
                "id": "tls-" + str(int(time.time() * 1000)),
                "ts": int(time.time() * 1000),
                "method": "",
                "scheme": "https",
                "host": str(host),
                "port": port,
                "path": "",
                "reqHeaders": [],
                "reqBodyBytes": 0,
                "tlsPinningSuspected": True,
            }
        )
    except Exception as e:
        ctx.log.warn(f"aya: tls_failed_client emit failed: {e}")
