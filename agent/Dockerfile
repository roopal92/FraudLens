# syntax=docker/dockerfile:1
# FraudLens agent — Cloud Run image (uv-based)
FROM python:3.12-slim AS base
ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=8080 \
    FRAUDLENS_LIVE=1
WORKDIR /app

# uv for fast, reproducible installs
COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /bin/

COPY pyproject.toml README.md ./
COPY fraudlens_agent ./fraudlens_agent
RUN uv pip install --system -e .

EXPOSE 8080
# Cloud Run injects $PORT; bind all interfaces.
CMD ["sh", "-c", "uvicorn fraudlens_agent.server:app --host 0.0.0.0 --port ${PORT}"]
