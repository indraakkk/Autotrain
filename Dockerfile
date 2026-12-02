# Autotrain remote MCP server (Claude custom connector).
FROM oven/bun:1-slim

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8787 \
    AUTOTRAIN_PROFILE=/data/profile.json

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY tsconfig.json ./
COPY src ./src

# The profile lives on a volume at /data. Platform volumes are mounted root-owned, so the server
# runs as the image's default user; it holds only this athlete's own key and profile.
RUN mkdir -p /data
VOLUME ["/data"]

EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD bun -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["bun", "run", "src/http.ts"]
