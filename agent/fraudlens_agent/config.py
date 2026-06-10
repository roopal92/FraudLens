"""Runtime configuration for FraudLens.

Every environment variable the backend reads (other than the .env loading in
``_env.py``) is resolved HERE, once, into a frozen :class:`Settings` object that
is passed explicitly to the components that need it. No other module calls
``os.getenv``.
"""
from __future__ import annotations

import os
from dataclasses import dataclass

from ._env import load_env

_OTLP_SUFFIX = "/v1/traces"


def _truthy(value: str | None) -> bool:
    return (value or "").strip().lower() in ("1", "true", "yes", "on")


def _gemini_credentials_present() -> bool:
    """True when some Gemini auth path (Developer API key or Vertex ADC) is configured."""
    if os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY"):
        return True
    return _truthy(os.getenv("GOOGLE_GENAI_USE_VERTEXAI")) and bool(os.getenv("GOOGLE_CLOUD_PROJECT"))


def _parse_headers(raw: str | None) -> tuple[tuple[str, str], ...]:
    """Parse OTLP-style header strings: ``key1=value1,key2=value2``."""
    pairs: list[tuple[str, str]] = []
    for part in (raw or "").split(","):
        if "=" in part:
            k, _, v = part.partition("=")
            if k.strip():
                pairs.append((k.strip(), v.strip()))
    return tuple(pairs)


def _parse_origins(raw: str | None) -> tuple[str, ...]:
    origins = tuple(o.strip() for o in (raw or "").split(",") if o.strip())
    return origins or ("*",)


@dataclass(frozen=True)
class Settings:
    """Immutable runtime configuration (built once from the environment)."""

    model: str = "gemini-2.5-flash"
    offline: bool = True
    # --- Arize Phoenix ---
    phoenix_endpoint: str | None = None        # PHOENIX_COLLECTOR_ENDPOINT, verbatim
    phoenix_api_key: str | None = None         # PHOENIX_API_KEY -> Authorization: Bearer
    phoenix_headers: tuple[tuple[str, str], ...] = ()   # PHOENIX_CLIENT_HEADERS (k=v,k2=v2)
    phoenix_project: str = "fraudlens-prod"
    # --- live loop ---
    live_enabled: bool = True
    live_interval: float = 2.5
    live_idle_suspend_s: float = 45.0          # suspend generation when no consumers this long
    # --- HTTP ---
    cors_origins: tuple[str, ...] = ("*",)
    # --- stores / paging ---
    store_capacity: int = 500
    traces_page_cap: int = 200
    txn_capacity: int = 256                    # generated-transaction LRU cap
    improve_case_cap: int = 8                  # max failing cases fed to the improvement loop
    # --- tracing knobs ---
    trace_console: bool = False
    batch_export: bool = True

    @property
    def mode(self) -> str:
        """Contract value for /healthz `mode`."""
        return "offline-deterministic" if self.offline else f"gemini:{self.model}"

    @property
    def phoenix_otlp_endpoint(self) -> str | None:
        """The OTLP HTTP traces endpoint. If the configured endpoint already ends in
        /v1/traces it is used as-is, otherwise the path is appended."""
        ep = self.phoenix_endpoint
        if not ep:
            return None
        ep = ep.rstrip("/")
        return ep if ep.endswith(_OTLP_SUFFIX) else ep + _OTLP_SUFFIX

    @property
    def phoenix_base_url(self) -> str | None:
        """Base URL for the arize-phoenix-client REST API (no /v1/traces suffix)."""
        ep = self.phoenix_endpoint
        if not ep:
            return None
        ep = ep.rstrip("/")
        return ep[: -len(_OTLP_SUFFIX)] if ep.endswith(_OTLP_SUFFIX) else ep


def load_settings() -> Settings:
    """Build Settings from the environment (after .env loading)."""
    load_env()
    offline = _truthy(os.getenv("FRAUDLENS_OFFLINE")) or not _gemini_credentials_present()
    return Settings(
        model=os.getenv("FRAUDLENS_MODEL", "gemini-2.5-flash"),
        offline=offline,
        phoenix_endpoint=os.getenv("PHOENIX_COLLECTOR_ENDPOINT") or None,
        phoenix_api_key=os.getenv("PHOENIX_API_KEY") or None,
        phoenix_headers=_parse_headers(os.getenv("PHOENIX_CLIENT_HEADERS")),
        phoenix_project=os.getenv("FRAUDLENS_PHOENIX_PROJECT", "fraudlens-prod"),
        live_enabled=_truthy(os.getenv("FRAUDLENS_LIVE", "1")),
        live_interval=float(os.getenv("FRAUDLENS_LIVE_INTERVAL", "2.5")),
        live_idle_suspend_s=float(os.getenv("FRAUDLENS_LIVE_IDLE_SUSPEND", "45")),
        cors_origins=_parse_origins(os.getenv("FRAUDLENS_CORS_ORIGINS")),
        store_capacity=int(os.getenv("FRAUDLENS_STORE_CAPACITY", "500")),
        traces_page_cap=int(os.getenv("FRAUDLENS_TRACES_CAP", "200")),
        txn_capacity=int(os.getenv("FRAUDLENS_TXN_CAPACITY", "256")),
        improve_case_cap=int(os.getenv("FRAUDLENS_IMPROVE_CASE_CAP", "8")),
        trace_console=_truthy(os.getenv("FRAUDLENS_TRACE_CONSOLE")),
        batch_export=_truthy(os.getenv("FRAUDLENS_BATCH", "1")),
    )
