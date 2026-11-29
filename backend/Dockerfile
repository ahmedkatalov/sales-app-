FROM ghcr.io/xtls/xray-core:26.10.31@sha256:ceabeac03a89d991d2a247361825c1d1d2e9c91cd5dc010f298c7dc0c2f325c9 AS vpn
FROM golang:1.21-alpine

# tzdata + фиксированный пояс: created_at пишется в местном времени, а SQL
# сравнивает через date(...,'localtime') — иначе продажи у полуночи попадали не в тот день.
RUN apk add --no-cache gcc musl-dev tzdata
COPY --from=vpn /usr/local/bin/xray /usr/local/bin/xray
ENV TZ=Europe/Moscow

WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN mkdir -p /app/data
RUN CGO_ENABLED=1 CGO_CFLAGS="-D_LARGEFILE64_SOURCE" go build -o server .

CMD ["./server"]
