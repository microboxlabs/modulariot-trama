# syntax=docker/dockerfile:1.7
# trama-server with the web viewer bundle and the public site. The desktop app is not built.

FROM node:24.22.1-trixie-slim AS viewer
WORKDIR /src
RUN npm install --global --ignore-scripts pnpm@12.23.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json vite.viewer.config.ts vite.site.config.ts ./
COPY viewer ./viewer
COPY site ./site
COPY src ./src
# The site's platform API and the account page's sign-in. Without a client id the account page says sign-in is not available.
ARG TRAMA_SITE_PLATFORM_API_URL= \
    TRAMA_SITE_OIDC_DOMAIN= \
    TRAMA_SITE_OIDC_CLIENT_ID= \
    TRAMA_SITE_OIDC_AUDIENCE=
RUN pnpm exec vite build --config vite.viewer.config.ts \
    && pnpm exec vite build --config vite.site.config.ts

FROM rust:1.100.0-slim-trixie AS server
WORKDIR /src
COPY src-tauri ./src-tauri
# -p builds only trama-server's dependency graph; tauri and webkit are not compiled.
RUN --mount=type=cache,id=cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=trama-target,target=/src/src-tauri/target \
    cargo build --manifest-path src-tauri/Cargo.toml --release --locked -p trama-server \
    && install -D src-tauri/target/release/trama-server /out/trama-server \
    && mkdir -p /out/data

FROM gcr.io/distroless/cc-debian13:nonroot
COPY --from=server /out/trama-server /usr/local/bin/trama-server
COPY --from=viewer /src/dist-viewer /app/viewer
# Served only when TRAMA_SITE_DIR=/app/site is set.
COPY --from=viewer /src/dist-site /app/site
COPY --from=server --chown=65532:65532 /out/data /data
ENV TRAMA_BIND=0.0.0.0:8787 \
    TRAMA_DATA_DIR=/data \
    TRAMA_STATIC_DIR=/app/viewer
USER 65532:65532
VOLUME ["/data"]
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/trama-server"]
