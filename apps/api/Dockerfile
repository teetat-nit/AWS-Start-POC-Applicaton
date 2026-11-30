# Identity service (auth + RBAC). Build context = repository root (pnpm workspace). Built by CDK (infra) or:
#   docker build -f apps/api/Dockerfile -t happy-path-identity .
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
# "api..." = the api and the workspace packages it depends on (@happy-path/platform).
RUN pnpm install --frozen-lockfile --filter "api..."
COPY packages/platform packages/platform
COPY apps/api apps/api
RUN pnpm --filter @happy-path/platform build && pnpm --filter api build

# React SPA, served by the API only when SERVE_WEB_DIR is set (dev-only ALB hosting without CloudFront).
# Debian-based so Vite/Tailwind native bindings use their glibc builds.
FROM node:26-slim AS web-build
RUN npm install -g pnpm@12.23.0
WORKDIR /repo
COPY --from=manifests /repo /repo
RUN pnpm install --frozen-lockfile --filter web
COPY apps/web apps/web
RUN pnpm --filter web exec vite build

FROM manifests AS prod-deps
RUN pnpm install --frozen-lockfile --prod --filter "api..."

FROM node:26-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=prod-deps --chown=node:node /repo/node_modules ./node_modules
COPY --from=prod-deps --chown=node:node /repo/packages/platform/node_modules ./packages/platform/node_modules
COPY --from=prod-deps --chown=node:node /repo/apps/api/node_modules ./apps/api/node_modules
COPY --from=build --chown=node:node /repo/packages/platform/dist ./packages/platform/dist
COPY --chown=node:node packages/platform/package.json ./packages/platform/
COPY --from=build --chown=node:node /repo/apps/api/dist ./apps/api/dist
COPY --chown=node:node apps/api/package.json ./apps/api/
COPY --from=web-build --chown=node:node /repo/apps/web/dist ./apps/web/dist
WORKDIR /repo/apps/api
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "dist/main.js"]
