# Camou Sync: one small binary, data in /data.
FROM rust:1-slim-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src src
RUN cargo build --release --locked

FROM debian:bookworm-slim
RUN useradd --system --uid 10001 --home-dir /data --shell /usr/sbin/nologin camou \
  && mkdir /data && chown camou:camou /data
COPY --from=build /src/target/release/camou-sync /usr/local/bin/camou-sync
USER camou
ENV CAMOU_SYNC_ADDR=0.0.0.0:8787 \
    CAMOU_SYNC_DATA=/data
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["camou-sync", "health"]
ENTRYPOINT ["camou-sync"]
CMD ["serve"]
