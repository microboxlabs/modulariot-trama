# syntax=docker/dockerfile:1.7
# trama-island agent with the DuckDB CLI 2.0.1. Build from the repo root:
#   docker build -f src-tauri/crates/trama-island/Dockerfile -t trama-island .

ARG TARGETARCH

FROM rust:1.100.0-slim-trixie AS build
WORKDIR /src
COPY src-tauri ./src-tauri
COPY recetas ./recetas
# trama-recipes embeds recetas/; without it the build passes with an empty catalog.
RUN test -n "$(find recetas -mindepth 2 -maxdepth 2 -name receta.json)"
RUN --mount=type=cache,id=cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=trama-island-target,target=/src/src-tauri/target \
    cargo build --manifest-path src-tauri/Cargo.toml --release --locked -p trama-island \
    && install -D src-tauri/target/release/trama-island /out/trama-island

FROM scratch AS duckdb-amd64
ADD --checksum=sha256:b676268be4d39e4e41a904442c9796c9914e645cc085c7505f048f2c992b5eca \
    https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-cli-linux-amd64.tar.gz /duckdb.tar.gz

FROM scratch AS duckdb-arm64
ADD --checksum=sha256:84e37891fcc45c887e30220f51a4914995cd8174139e87f8efd311ac83c956a7 \
    https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-cli-linux-arm64.tar.gz /duckdb.tar.gz

FROM duckdb-${TARGETARCH} AS duckdb-archive

FROM debian:trixie-slim AS duckdb
COPY --from=duckdb-archive /duckdb.tar.gz /tmp/duckdb.tar.gz
RUN mkdir /tmp/duckdb \
    && tar -xzf /tmp/duckdb.tar.gz -C /tmp/duckdb \
    && install -D -m 0755 /tmp/duckdb/duckdb /out/duckdb

FROM debian:trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 65532 nonroot \
    && useradd --uid 65532 --gid 65532 --no-create-home --home-dir /nonexistent nonroot \
    && install -d -o 65532 -g 65532 /datos
COPY --from=duckdb /out/duckdb /usr/local/bin/duckdb
COPY --from=build /out/trama-island /usr/local/bin/trama-island
RUN duckdb -version | grep -qE '^v2\.0\.1( |$)'
USER 65532:65532
VOLUME ["/datos"]
ENTRYPOINT ["trama-island", "agent", "--data", "/datos"]
