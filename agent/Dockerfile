# syntax=docker/dockerfile:1
# FraudLens agent — Cloud Run image (uv, two-phase cached install pinned to uv.lock)
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    PORT=8080 \
    PATH="/app/.venv/bin:$PATH"

COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /bin/

WORKDIR /app

# Phase 1: dependencies only (cached unless the lockfile changes).
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

# Phase 2: the project itself (non-editable).
COPY README.md ./
COPY fraudlens_agent ./fraudlens_agent
RUN uv sync --frozen --no-dev --no-editable

# Non-root runtime user.
RUN useradd --create-home --uid 10001 fraudlens \
    && chown -R fraudlens:fraudlens /app
USER fraudlens

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen(f\"http://127.0.0.1:{os.environ.get('PORT', '8080')}/healthz\", timeout=4)"]

# Cloud Run injects $PORT; bind all interfaces.
CMD ["sh", "-c", "uvicorn fraudlens_agent.server:create_app --factory --host 0.0.0.0 --port ${PORT}"]
