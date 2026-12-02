FROM node:24-bookworm-slim AS base
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node src/errors.mjs src/errors.mjs
COPY --chown=node:node src/service/ src/service/

FROM base AS web
COPY --chown=node:node server.mjs ./
COPY --chown=node:node src/host/ src/host/
COPY --chown=node:node src/speech.mjs src/speech.mjs
COPY --chown=node:node public/ public/
USER node
ENV HOST=0.0.0.0 PORT=4317
EXPOSE 4317
HEALTHCHECK --interval=10s --timeout=4s --start-period=10s CMD node -e "fetch('http://127.0.0.1:4317/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]

FROM base AS agent
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils unzip \
    && rm -rf /var/lib/apt/lists/*
COPY --chown=node:node agent-service.mjs agent.mjs bank.mjs workspace.mjs ./
COPY --chown=node:node src/ src/
COPY --chown=node:node data/ data/
RUN mkdir -p /app/.runtime /run/saldo-credentials && chown node:node /app/.runtime /run/saldo-credentials && chmod 700 /run/saldo-credentials
USER node
ENV AGENT_HOST=0.0.0.0 AGENT_PORT=4318 SALDO_DB=/app/.runtime/saldo.sqlite
EXPOSE 4318
HEALTHCHECK --interval=5s --timeout=4s --start-period=10s CMD node -e "fetch('http://127.0.0.1:4318/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "agent-service.mjs"]

# Retain the existing single-container deployment script. It also starts two separate Node processes.
FROM agent AS standalone
COPY --chown=node:node server.mjs ./
COPY --chown=node:node public/ public/
COPY --chown=node:node scripts/start.mjs scripts/start.mjs
ENV HOST=0.0.0.0 PORT=4317
EXPOSE 4317
HEALTHCHECK --interval=10s --timeout=4s --start-period=10s CMD node -e "fetch('http://127.0.0.1:4317/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "scripts/start.mjs"]
