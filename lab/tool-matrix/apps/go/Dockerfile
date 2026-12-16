FROM golang:1 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
# Defaults keep frame pointers and symbols (no -ldflags "-s -w").
RUN CGO_ENABLED=0 go build -o /tm-go .

FROM debian:bookworm-slim
COPY --from=build /tm-go /tm-go
EXPOSE 8080
CMD ["/tm-go"]
