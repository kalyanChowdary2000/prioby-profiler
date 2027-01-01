# The Prioby UI: one Node file and one page, no packages. Build context is the repo root:
#   docker build -f ui/Dockerfile -t prioby-ui .
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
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
