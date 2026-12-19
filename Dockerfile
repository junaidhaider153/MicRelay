# MicRelay single-service production image: Express API + Socket.IO + built SPA (ADR-016/017, T2.6).
# WORKDIR /app matches runtime path resolution in apps/api/dist/server.js:
# - apps/api/dist/../../web/dist       -> /app/apps/web/dist
# - apps/api/dist/../../../configs/... -> /app/configs/room_policy.yaml
FROM node:24-slim AS build
WORKDIR /app
RUN corepack enable

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json prisma.config.ts ./
COPY configs ./configs
COPY packages ./packages
COPY apps ./apps
COPY database ./database

RUN pnpm install --frozen-lockfile
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build pnpm exec prisma generate
RUN pnpm --filter @micrelay/web build && pnpm --filter @micrelay/api build

FROM node:24-slim AS run
WORKDIR /app
ENV NODE_ENV=production SERVE_WEB=true TRUST_PROXY=1
RUN corepack enable

COPY --from=build --chown=node:node /app ./
USER node

EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const port = process.env.PORT || process.env.API_PORT || 4000; fetch('http://127.0.0.1:' + port + '/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));"

# Apply pending Prisma migrations, then start the single-origin API + Socket.IO + SPA server.
# Neon note: DATABASE_URL must be the DIRECT (non-pooled) connection URL for `prisma migrate deploy`.
CMD ["sh", "-c", "pnpm exec prisma migrate deploy && node apps/api/dist/server.js"]
