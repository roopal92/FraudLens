"""Shared fixtures. All tests run offline: no network, no Phoenix, no API keys.

The environment is pinned BEFORE the package import so the .env loader cannot
flip the suite online, and Settings are constructed explicitly (never from env)
so test behaviour is hermetic.
"""
import os

os.environ["FRAUDLENS_OFFLINE"] = "1"
os.environ["FRAUDLENS_LIVE"] = "0"
os.environ.pop("PHOENIX_COLLECTOR_ENDPOINT", None)
os.environ.pop("PHOENIX_API_KEY", None)

import pytest  # noqa: E402

from fraudlens_agent.config import Settings  # noqa: E402
from fraudlens_agent.runtime import Runtime, build_runtime  # noqa: E402


def make_settings(**overrides) -> Settings:
    base = dict(
        model="gemini-2.5-flash",
        offline=True,
        phoenix_endpoint=None,
        phoenix_api_key=None,
        phoenix_headers=(),
        phoenix_project="fraudlens-test",
        live_enabled=False,
        live_interval=0.1,
        live_idle_suspend_s=45.0,
        cors_origins=("*",),
        store_capacity=200,
        traces_page_cap=200,
        txn_capacity=64,
        improve_case_cap=8,
        trace_console=False,
        batch_export=False,
    )
    base.update(overrides)
    return Settings(**base)


@pytest.fixture
def settings() -> Settings:
    return make_settings()


@pytest.fixture
def rt(settings) -> Runtime:
    return build_runtime(settings)
