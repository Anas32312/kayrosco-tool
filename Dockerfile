# One build of the whole workspace, four small entry points:
#   api    the REST API and content API         (port 4000)
#   worker collection, pipeline, webhooks, alerts
#   tools  one-shot: apply migrations, seed the first tenant and places
#   panel  the review panel                      (port 3000)
# Build any one with:  docker build --target api -t hub-api .
FROM node:22-bookworm-slim AS build
ENV CI=true NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

FROM node:22-bookworm-slim AS base
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
RUN groupadd --system hub && useradd --system --gid hub --home /app hub
WORKDIR /app
COPY --from=build --chown=hub:hub /app /app
USER hub

FROM base AS api
EXPOSE 4000
CMD ["node", "apps/api/dist/main.js"]

FROM base AS worker
CMD ["node", "apps/worker/dist/main.js"]

FROM base AS tools
WORKDIR /app/packages/db
CMD ["sh", "-c", "./node_modules/.bin/tsx src/migrate.ts && ./node_modules/.bin/tsx src/seed.ts"]

FROM base AS panel
EXPOSE 3000
WORKDIR /app/apps/panel
CMD ["node", "scripts/next.mjs", "start", "-p", "3000"]
