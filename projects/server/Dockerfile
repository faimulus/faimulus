ARG NODE_VERSION=24.7.0-alpine

# Build workspace artifacts for the server and its SDK dependencies.
FROM node:${NODE_VERSION} AS builder
WORKDIR /app

COPY package.json package-lock.json LICENSE ./
COPY tsconfig.base.json tsconfig.json ./
COPY scripts ./scripts
COPY projects/driver-sdk/package.json ./projects/driver-sdk/package.json
COPY projects/driver-sdk/tsconfig.build.json ./projects/driver-sdk/tsconfig.build.json
COPY projects/driver-sdk/src ./projects/driver-sdk/src
COPY projects/core/package.json ./projects/core/package.json
COPY projects/core/tsconfig.build.json ./projects/core/tsconfig.build.json
COPY projects/core/src ./projects/core/src
COPY projects/server/package.json ./projects/server/package.json
COPY projects/server/tsconfig.build.json ./projects/server/tsconfig.build.json
COPY projects/server/src ./projects/server/src

RUN --mount=type=cache,target=/root/.npm npm ci
RUN npm run build:driver-sdk
RUN npm run build:core
RUN npm run build:server

# Install only production dependencies needed at runtime.
FROM node:${NODE_VERSION} AS prod-deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY projects/driver-sdk/package.json ./projects/driver-sdk/package.json
COPY projects/core/package.json ./projects/core/package.json
COPY projects/server/package.json ./projects/server/package.json

RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --workspace @faimulus/driver-sdk --workspace @faimulus/core --workspace @faimulus/server

# Runtime image.
FROM node:${NODE_VERSION} AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV WORKSPACE_SOURCES='[{"id":"application","path":"/app/workspace","priority":0,"readonly":true}]'

# Keep runtime node_modules only, while preserving workspace resolution for @faimulus/core.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/projects/driver-sdk/package.json ./projects/driver-sdk/package.json
COPY --from=prod-deps /app/projects/core/package.json ./projects/core/package.json
COPY --from=builder /app/projects/driver-sdk/dist ./projects/driver-sdk/dist
COPY --from=builder /app/projects/core/dist ./projects/core/dist
COPY --from=builder /app/dist/projects/server ./dist/projects/server
RUN mkdir -p /app/data /app/workspace/memory && \
    chown -R node:node /app/data /app/workspace
USER node
EXPOSE 3000
CMD ["node", "dist/projects/server/main.js"]
