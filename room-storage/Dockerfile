FROM docker.io/library/node:24-bookworm-slim AS dependencies

WORKDIR /opt/excaliroll
RUN corepack enable
COPY . .
RUN pnpm --filter @excaliroll/room-storage install --prod --frozen-lockfile --ignore-scripts

FROM docker.io/library/node:24-bookworm-slim

WORKDIR /opt/excaliroll
COPY --from=dependencies /opt/excaliroll/node_modules ./node_modules
COPY --from=dependencies /opt/excaliroll/room-storage ./room-storage
WORKDIR /opt/excaliroll/room-storage
RUN node -e "require('classic-level')"
CMD ["node", "server.mjs"]
