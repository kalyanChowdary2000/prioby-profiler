# The Prioby UI: one Node file and one page, no packages. Build context is the repo root:
#   docker build -f ui/Dockerfile -t prioby-ui .
FROM node:25-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="prioby-ui" \
      org.opencontainers.image.description="The Prioby page: waits per function, flame graphs, charts, build compare and host status, read from a Parca server" \
      org.opencontainers.image.source="https://github.com/kalyanChowdary2000/prioby-profiler" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
WORKDIR /app
COPY LICENSE /licenses/LICENSE
COPY tools/compare/compare.mjs tools/compare/
COPY ui/server.mjs ui/index.html ui/app.js ui/views.js ui/
USER node
EXPOSE 7171
HEALTHCHECK --interval=30s --timeout=5s CMD ["node", "-e", "fetch('http://127.0.0.1:7171/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "ui/server.mjs"]
