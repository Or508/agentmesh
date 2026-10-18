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
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/backend/package.json ./backend/package.json
COPY --from=build /app/backend/dist ./backend/dist
WORKDIR /app/backend
USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]
