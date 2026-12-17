FROM golang:1 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go *.html ./
# frame pointers and symbols kept (no -ldflags "-s -w"), so Prioby names every function
RUN CGO_ENABLED=0 go build -o /store .

FROM debian:bookworm-slim
COPY --from=build /store /store
EXPOSE 8080
CMD ["/store"]
