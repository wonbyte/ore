# ore's SSH gateway (README, "SSH gateway"): a static Go binary on Alpine,
# run by Cloudflare Containers behind the Worker's connect handler. Base
# images are pinned by digest so a re-pushed tag cannot change what runs;
# Dependabot keeps them current.
FROM docker.io/library/golang:1.24-alpine@sha256:8bee1901f1e530bfb4a7850aa7a479d17ae3a18beb6e09064ed54cfd245b7191 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags=-s -o /ore-ssh .

# `docker build --target test ssh` runs the gateway's tests.
FROM build AS test
RUN go vet ./... && go test -count=1 ./...

FROM docker.io/library/alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
RUN adduser -D -H -s /sbin/nologin ore
COPY --from=build /ore-ssh /usr/local/bin/ore-ssh
USER ore
EXPOSE 2222
ENTRYPOINT ["/usr/local/bin/ore-ssh"]
