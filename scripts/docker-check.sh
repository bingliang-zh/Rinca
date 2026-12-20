#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp_root="$(mktemp -d)"
trap 'rm -rf "$tmp_root"' EXIT

# The root Compose file deliberately requires a local .env. Validate a
# disposable copy so the check never creates or changes developer settings.
cp "$repo_root/docker-compose.yml" "$tmp_root/docker-compose.yml"
cp "$repo_root/.env.example" "$tmp_root/.env"

# BuildKit only parses the Dockerfile here; host networking avoids a
# Docker Desktop proxy EOF while resolving the base-image metadata. The plain
# `docker build .` parses the final stage (hub-only); the searxng-runtime
# bundle stage is also parse-checked explicitly.
docker build --check --network host "$repo_root"
docker build --check --network host --target searxng-runtime "$repo_root"
docker compose --project-directory "$tmp_root" -f "$tmp_root/docker-compose.yml" config --quiet
# The opt-in single-container SearXNG bundle override must also stay valid.
docker compose --project-directory "$tmp_root" -f "$tmp_root/docker-compose.yml" -f "$repo_root/docker-compose.searxng-bundle.yml" config --quiet
# The opt-in QUIC override must stay valid without publishing UDP by default.
docker compose --project-directory "$tmp_root" -f "$tmp_root/docker-compose.yml" -f "$repo_root/docker-compose.quic.yml" config --quiet
docker compose -f "$repo_root/deploy/comfyui/docker-compose.yml" config --quiet
bash "$repo_root/deploy/tests/deploy-scripts.test.sh"
python3 -m unittest discover -s "$repo_root/deploy/comfyui-ops-agent" -p '*_test.py'
