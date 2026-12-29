# Build stage
# Base image pinned to minor version to prevent silent supply-chain drift
# between builds. Bump deliberately when upgrading Node / Alpine.
# Keep within the engines range in package.json (jsdom has the strictest one).
FROM node:24.24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
# vite-plugin-sri-gen emits an inline import map containing integrity metadata
# for lazy/transitive chunks. Bind that exact inline script to the CSP so the
# browser accepts the map and can enforce those hashes. The generator fails the
# image build if the import map or CSP placeholder ever drifts.
RUN node scripts/generate-security-headers.mjs \
    dist/index.html security-headers.conf /tmp/security-headers.conf

# Serve stage — pinned to Alpine 3.23 explicitly because nginx:1.29-alpine
# (unpinned) was tracking an older Alpine where xz-libs and nghttp2-libs
# fixes hadn't propagated. Alpine 3.23 has nghttp2 1.69.0-r0 and xz 5.8.3-r0,
# both newer than the CVE-fix versions Trivy was waiting for.
#
# `apk upgrade` is still here so each build pulls in any subsequent Alpine
# 3.23 patches without needing a Dockerfile bump.
FROM nginx:1.29-alpine3.23
RUN apk update && apk upgrade --no-cache && rm -rf /var/cache/apk/*
COPY --from=build /app/dist /usr/share/nginx/html
# Ship the reverse-proxy config as an envsubst template. The stock nginx
# entrypoint (20-envsubst-on-templates.sh) renders every
# /etc/nginx/templates/*.template into /etc/nginx/conf.d/ at container
# start, substituting only the env vars that are actually set — so the
# ADMIN_UPSTREAM / RUNTIME_UPSTREAM placeholders below are filled while
# nginx's own $host / $request_uri / $upstream variables are preserved.
COPY default.conf.template /etc/nginx/templates/default.conf.template
# Shared security-header include referenced by the rendered config. Placed
# outside /etc/nginx/templates on purpose — it contains no substitutable
# variables and must not go through envsubst.
COPY --from=build /tmp/security-headers.conf /etc/nginx/snippets/security-headers.conf
# JSON body served for proxy 502/503/504 errors (error_page in the template)
# so API callers never get nginx's HTML error page.
COPY 50x.json /usr/share/nginx/html/50x.json
# Default upstreams match the bundled docker-compose service names, so the
# image works out of the box. Override either var at deploy time to point
# the bundled proxy at different admin / runtime hosts without rebuilding.
ENV ADMIN_UPSTREAM=http://cycles-admin:7979 \
    RUNTIME_UPSTREAM=http://cycles-server:7878
EXPOSE 80
# Liveness: nginx serves the SPA shell. Drives the compose/orchestrator
# healthcheck so a crashed nginx is detected and restarted.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget --spider -q http://127.0.0.1/ || exit 1
CMD ["nginx", "-g", "daemon off;"]
