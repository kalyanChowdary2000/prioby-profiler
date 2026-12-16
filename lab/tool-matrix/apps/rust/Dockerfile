FROM rust:1-bookworm AS build
WORKDIR /src
ENV RUSTFLAGS="-C force-frame-pointers=yes"
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/src/target \
    cargo build --release --locked && cp target/release/tm-rust /tm-rust

FROM debian:bookworm-slim
# reqwest (pulled in with rustls by pyroscope) panics with "No CA certificates were loaded from the system" without these.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /tm-rust /tm-rust
EXPOSE 8080
CMD ["/tm-rust"]
