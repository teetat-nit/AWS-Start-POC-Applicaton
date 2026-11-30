# Sales service (customers, products, orders). Build context = repository root (pnpm workspace).
#   docker build -f apps/orders/Dockerfile -t happy-path-sales .
FROM node:26-alpine AS base
RUN npm install -g pnpm@12.23.0
WORKDIR /repo

# Every workspace manifest, so pnpm can validate the lockfile in filtered installs.
FROM base AS manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/orders/package.json apps/orders/
COPY apps/web/package.json apps/web/
COPY packages/platform/package.json packages/platform/
COPY infra/package.json infra/

FROM manifests AS build
RUN pnpm install --frozen-lockfile --filter "orders..."
COPY packages/platform packages/platform
COPY apps/orders apps/orders
RUN pnpm --filter @happy-path/platform build && pnpm --filter orders build

FROM manifests AS prod-deps
RUN pnpm install --frozen-lockfile --prod --filter "orders..."

FROM node:26-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=prod-deps --chown=node:node /repo/node_modules ./node_modules
COPY --from=prod-deps --chown=node:node /repo/packages/platform/node_modules ./packages/platform/node_modules
COPY --from=prod-deps --chown=node:node /repo/apps/orders/node_modules ./apps/orders/node_modules
COPY --from=build --chown=node:node /repo/packages/platform/dist ./packages/platform/dist
COPY --chown=node:node packages/platform/package.json ./packages/platform/
COPY --from=build --chown=node:node /repo/apps/orders/dist ./apps/orders/dist
COPY --chown=node:node apps/orders/package.json ./apps/orders/
WORKDIR /repo/apps/orders
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:3001/api/sales/health || exit 1
CMD ["node", "dist/main.js"]
