ARG NODE_VERSION=24.7.0-alpine
ARG NGINX_VERSION=alpine3.22

FROM node:${NODE_VERSION} AS builder
WORKDIR /app
ARG DOCS_BASE=/
ENV DOCS_BASE=${DOCS_BASE}

COPY package.json package-lock.json tsconfig.base.json ./
COPY projects/docs/package.json ./projects/docs/package.json
COPY projects/docs/typedoc.json ./projects/docs/typedoc.json
COPY projects/docs/content ./projects/docs/content
COPY projects/core/package.json projects/core/tsconfig.json ./projects/core/
COPY projects/core/src ./projects/core/src
COPY projects/driver-sdk/package.json projects/driver-sdk/tsconfig.json ./projects/driver-sdk/
COPY projects/driver-sdk/src ./projects/driver-sdk/src

RUN --mount=type=cache,target=/root/.npm npm ci
RUN npm run build:docs

FROM nginxinc/nginx-unprivileged:${NGINX_VERSION} AS runner
USER root
ARG DOCS_BASE=/
COPY projects/docs/nginx.conf /etc/nginx/nginx.conf
COPY --from=builder /app/projects/docs/content/.vitepress/dist /tmp/docs-site
RUN set -eu; \
    case "${DOCS_BASE}" in \
      /) target="/usr/share/nginx/html" ;; \
      /*/) target="/usr/share/nginx/html/${DOCS_BASE#/}"; target="${target%/}" ;; \
      *) echo "DOCS_BASE must start and end with /" >&2; exit 1 ;; \
    esac; \
    mkdir -p "${target}"; \
    cp -a /tmp/docs-site/. "${target}/"; \
    rm -rf /tmp/docs-site; \
    chown -R nginx:nginx /usr/share/nginx/html
USER nginx
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 CMD wget -q -O - http://127.0.0.1:8080/healthz || exit 1
CMD ["nginx", "-c", "/etc/nginx/nginx.conf", "-g", "daemon off;"]
