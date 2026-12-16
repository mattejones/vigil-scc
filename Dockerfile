# Debian (glibc) base: better-sqlite3 ships prebuilt binaries for it.
# On node:20-alpine (musl) there is no prebuild, so npm falls back to node-gyp,
# which needs a Python/C++ toolchain that alpine doesn't have.
FROM node:20-bookworm-slim AS base
WORKDIR /app

# Install dependencies. The toolchain is a fallback for native modules
# (better-sqlite3) if no prebuilt binary matches; it never reaches the runner.
FROM base AS deps
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
COPY client/package*.json ./client/
RUN npm ci
RUN cd client && npm ci

# Build client
FROM deps AS client-build
COPY client/ ./client/
RUN cd client && npm run build

# Build server
FROM deps AS server-build
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# Production dependencies only, reusing the already-built native modules
FROM deps AS prod-deps
RUN npm prune --omit=dev

# Production image
FROM base AS runner
ENV NODE_ENV=production

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=server-build /app/dist ./dist
COPY --from=client-build /app/client/dist ./client/dist
COPY package*.json ./

VOLUME ["/app/data"]
EXPOSE 3000 3001

CMD ["node", "dist/index.js"]
