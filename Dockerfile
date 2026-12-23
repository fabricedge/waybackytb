FROM rust:1.85-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY web ./web
RUN cargo build --release --locked --bin ytb-wayback --bin ytb-wayback-web

FROM debian:bookworm-slim
RUN useradd --create-home --uid 10001 app
COPY --from=build /src/target/release/ytb-wayback /usr/local/bin/ytb-wayback
COPY --from=build /src/target/release/ytb-wayback-web /usr/local/bin/ytb-wayback-web
USER app
ENV YTB_WAYBACK_ADDR=0.0.0.0:8080 \
    YTB_WAYBACK_BIN=/usr/local/bin/ytb-wayback
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/ytb-wayback-web"]
