# Ein Container: Backend-API + gebaute Admin-Oberfläche.
FROM node:22-alpine AS admin
WORKDIR /build
COPY admin-web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY admin-web/ ./
RUN npm run build

FROM node:22-alpine AS backend
WORKDIR /build
COPY backend/package*.json ./
RUN npm ci --no-audit --no-fund
COPY backend/ ./
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=backend /build/node_modules ./node_modules
COPY --from=backend /build/dist ./dist
COPY --from=backend /build/package.json ./
COPY backend/database ./database
COPY --from=admin /build/dist ./public
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "dist/index.js"]
