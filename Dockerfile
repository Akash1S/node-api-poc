# ── Stage 1: build ────────────────────────────────────────────
FROM node:18-alpine AS builder
WORKDIR /app

COPY package*.json ./
COPY patches/ ./patches/
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# ── Stage 2: production image ──────────────────────────────────
FROM node:18-alpine
WORKDIR /app

# Copy already-patched node_modules from builder (avoids re-running patch-package)
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

EXPOSE 3000

CMD ["node", "--require", "./dist/instrumentation.js", "dist/index.js"]
