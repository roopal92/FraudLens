# syntax=docker/dockerfile:1
# ============================================================
# FraudLens — Cloud Run image
# bun for install + build (fast), Node for the standalone runtime
# (Next emits a Node server.js — run it on Node, not bun).
# ============================================================

# ---- deps: install with bun, frozen lockfile ----
FROM oven/bun:1 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# ---- build: produce .next/standalone ----
FROM oven/bun:1 AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# NEXT_PUBLIC_* vars are inlined into the bundle at BUILD time — they must be
# supplied here as a build arg (docker build --build-arg NEXT_PUBLIC_AGENT_URL=...).
# Setting them at runtime (e.g. Cloud Run --set-env-vars) has no effect.
ARG NEXT_PUBLIC_AGENT_URL
ENV NEXT_PUBLIC_AGENT_URL=$NEXT_PUBLIC_AGENT_URL
RUN bun run build

# ---- run: minimal Node runtime ----
FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# Cloud Run routes traffic to $PORT (defaults to 8080) and needs 0.0.0.0.
ENV HOSTNAME=0.0.0.0
ENV PORT=8080

RUN groupadd -r nodejs && useradd -r -g nodejs nextjs

# standalone bundle + static assets + public/
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

USER nextjs
EXPOSE 8080
CMD ["node", "server.js"]
