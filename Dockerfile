# Multi-stage Dockerfile para NexoFin AI Backend (contexto raíz del repositorio / Coolify)
FROM node:22-alpine AS builder

WORKDIR /app

COPY app/package*.json app/tsconfig.json ./
RUN npm ci

COPY app/src ./src
COPY app/db ./db

RUN npm run build

# Imagen de producción liviana
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=4100

COPY app/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/db ./db

USER node

EXPOSE 4100

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4100) + '/api/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/server.js"]

