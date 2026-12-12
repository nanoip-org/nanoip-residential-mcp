# Multi-stage Dockerfile for Glama MCP inspection and containerized stdio usage.
# Zero credentials are required to start the server and run the 3 L0 tools;
# optionally pass NANOIP_PROXY / NANOIP_PROXIES / NANOIP_PROXY_FILE at runtime for L1 tools.

FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
COPY data ./data
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/data ./data
COPY LICENSE README.md server.json ./

USER node
ENTRYPOINT ["node", "dist/cli.js"]
