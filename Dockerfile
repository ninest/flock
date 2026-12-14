# Flock: one image, run against a given DATABASE_URL. Migrations run on boot.
#   docker build -t flock . && docker run -p 2100:2100 -e DATABASE_URL=postgres://... flock
# The server runs its TypeScript sources directly (Node 24 strips types). Workspace
# packages stay symlinked outside node_modules, where Node allows type stripping.
FROM node:24-alpine AS base
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/server/package.json packages/server/
COPY packages/shared/package.json packages/shared/
COPY packages/dashboard/package.json packages/dashboard/
COPY packages/script/package.json packages/script/
COPY playground/package.json playground/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY packages packages
RUN pnpm --filter @flock/dashboard build && pnpm --filter @flock/script build

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod --filter "@flock/server..."

# The bundled GeoIP database: DB-IP IP to Country Lite (CC BY 4.0), about 8 MB.
FROM node:24-alpine AS geoip
WORKDIR /app
COPY scripts/download-dbip.sh scripts/
RUN sh scripts/download-dbip.sh country /app/geoip/dbip-country-lite.mmdb

# The bundled network-owner database: DB-IP IP to ASN Lite (CC BY 4.0), about 5 MB compressed.
FROM node:24-alpine AS asn
WORKDIR /app
COPY scripts/download-dbip.sh scripts/
RUN sh scripts/download-dbip.sh asn /app/asn/dbip-asn-lite.mmdb

FROM node:24-alpine
LABEL org.opencontainers.image.source="https://github.com/ninest/flock" \
      org.opencontainers.image.description="Flock: self-hostable, event-based analytics on Postgres"
WORKDIR /app
ENV NODE_ENV=production PORT=2100
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=prod-deps /app/packages/server/node_modules packages/server/node_modules
COPY --from=prod-deps /app/packages/shared/node_modules packages/shared/node_modules
COPY package.json ./
COPY packages/server/package.json packages/server/
COPY packages/server/src packages/server/src
COPY packages/shared/package.json packages/shared/
COPY packages/shared/src packages/shared/src
COPY --from=build /app/packages/dashboard/dist packages/dashboard/dist
COPY --from=build /app/packages/script/dist packages/script/dist
COPY --from=geoip /app/geoip/dbip-country-lite.mmdb packages/server/data/dbip-country-lite.mmdb
COPY --from=asn /app/asn/dbip-asn-lite.mmdb packages/server/data/dbip-asn-lite.mmdb
USER node
EXPOSE 2100
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 2100) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "packages/server/src/main.ts"]
