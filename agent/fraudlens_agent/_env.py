"""Load .env so GEMINI_API_KEY / PHOENIX_COLLECTOR_ENDPOINT etc. are picked up.

Searches the launch directory, agent/.env, and the repo-root .env (where the
project's GEMINI_API_KEY typically lives). Real process env always wins."""
from __future__ import annotations

import os
from pathlib import Path


def load_env() -> None:
    try:
        from dotenv import load_dotenv
    except Exception:
        return
    here = Path(__file__).resolve()
    candidates = [
        Path.cwd() / ".env",        # wherever you launched from
        here.parents[1] / ".env",   # agent/.env
        here.parents[2] / ".env",   # repo-root .env  ← project GEMINI_API_KEY lives here
    ]
    seen: set[str] = set()
    for c in candidates:
        try:
            rc = str(c.resolve())
        except Exception:
            continue
        if rc in seen or not c.exists():
            continue
        seen.add(rc)
        # override=False: an explicitly-exported env var still wins
        load_dotenv(c, override=False)
    _normalize_auth()


def _normalize_auth() -> None:
    """Honour whatever auth the config selects:

    - Vertex AI (GOOGLE_GENAI_USE_VERTEXAI=TRUE): use ADC + GOOGLE_CLOUD_PROJECT +
      GOOGLE_CLOUD_LOCATION. Do NOT inject a Developer-API key — that would route
      google-genai to the wrong backend.
    - Developer API: google-genai reads GOOGLE_API_KEY / GEMINI_API_KEY; map common
      alternate key names (e.g. GOOGLE_CLOUD_API_KEY) onto GOOGLE_API_KEY.
    """
    if os.getenv("GOOGLE_GENAI_USE_VERTEXAI", "").lower() in ("1", "true", "yes"):
        return
    if not os.getenv("GOOGLE_API_KEY") and not os.getenv("GEMINI_API_KEY"):
        for alt in ("GOOGLE_CLOUD_API_KEY", "GCP_API_KEY", "GENAI_API_KEY"):
            val = os.getenv(alt)
            if val:
                os.environ["GOOGLE_API_KEY"] = val
                break
