# Build installers for local deployments without a host Go toolchain.
FROM golang:1.27-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS build
WORKDIR /src
COPY go.mod go.sum ./
COPY cmd/hub-engine-daemon ./cmd/hub-engine-daemon
COPY internal ./internal
COPY proto/gen ./proto/gen
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    set -eu; mkdir /out; \
    for os in linux darwin windows; do \
      suffix=; if [ "$os" = windows ]; then suffix=.exe; fi; \
      for arch in amd64 arm64; do \
        CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -buildvcs=false -ldflags='-s -w' \
          -o "/out/hub-engine-daemon-$os-$arch$suffix" ./cmd/hub-engine-daemon; \
      done; \
    done

FROM scratch
COPY --from=build /out/ /
