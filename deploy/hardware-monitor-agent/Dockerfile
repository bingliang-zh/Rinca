# Syntax=docker/dockerfile:1
#
# The agent is a single static Go binary built from the repository root, so the
# runtime image carries no interpreter and no toolchain. Build with the repo as
# the context:
#
#   docker build -f deploy/hardware-monitor-agent/Dockerfile .
FROM golang:1.27-alpine AS build
WORKDIR /src
# The module needs the contract and its generated code; nothing else.
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY proto/gen ./proto/gen
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" \
      -o /out/hardware-monitor-agent ./cmd/hardware-monitor-agent

FROM scratch
COPY --from=build /out/hardware-monitor-agent /usr/local/bin/hardware-monitor-agent
# Unprivileged, like the systemd unit. `scratch` has no /etc/passwd, so run by
# numeric id; the agent only reads /host and the token file.
USER 65534:65534
ENV HARDWARE_AGENT_BIND=0.0.0.0 HARDWARE_AGENT_PORT=8191
ENTRYPOINT ["/usr/local/bin/hardware-monitor-agent"]
