"""CSRF protection for endpoints that act on a cookie (refresh, logout).

The refresh cookie is SameSite=Strict, so browsers do not send it cross-site. On top of that, a
browser request must come from a trusted origin: browsers always send Origin on cross-origin POSTs
and cannot forge it. Requests without Origin or Sec-Fetch-Site are not from a browser page (scripts,
servers) and are not a CSRF vector, so they pass.
"""

from fastapi import HTTPException, Request

from app.core.config import settings


def require_trusted_origin(request: Request) -> None:
    origin = request.headers.get("origin")
    if origin is not None:
        if origin.rstrip("/") not in {o.rstrip("/") for o in settings.csrf_trusted_origins}:
            raise HTTPException(status_code=403, detail="Untrusted origin")
        return
    if request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(status_code=403, detail="Cross-site request")
