# syntax=docker/dockerfile:1.7
# Build context is the repository root so the workspace lockfile can be used.

FROM node:22-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
COPY sandbox/package.json sandbox/

FROM base AS build
RUN npm ci --workspace backend --include-workspace-root=false
COPY tsconfig.base.json ./
COPY backend/ backend/
RUN npm run build -w backend

FROM base AS prod-deps
RUN npm ci --workspace backend --include-workspace-root=false --omit=dev

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
# Non-root engine uses setfacl so uid 10001 can use a mode-0700 workspace.
# The incident worker fetches repositories with git.
RUN apk add --no-cache acl git
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/backend/package.json ./backend/package.json
COPY --from=build /app/backend/dist ./backend/dist
COPY sandbox/package.json /app/sandbox/package.json
COPY sandbox/src /app/sandbox/src
COPY sandbox/test /app/sandbox/test
WORKDIR /app/backend
USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]
