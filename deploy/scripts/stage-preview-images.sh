#!/usr/bin/env bash
# Run over SSH before touching Preview's checkout, .env or database. The host
# uses its own GHCR read access; no operator or Actions token is forwarded.
set -euo pipefail
revision=$1 version=$2 target=$3 hub=$4 pi=$5 hub_only=$6 mode=${7:-tag}
[[ $revision =~ ^[0-9a-f]{40}$ && $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-preview\.[0-9]{8}\.[a-f0-9]+)?$ ]]
case "$target" in
  runtime) hub_name=ai-proxy-hub ;;
  searxng-runtime) hub_name=ai-proxy-hub-searxng ;;
  *) exit 2 ;;
esac

stage() {
  local source=$1 alias=$2 identity old_id new_id
  [[ $source =~ ^ghcr.io/[a-z0-9._-]+/[a-z0-9._-]+@sha256:[0-9a-f]{64}$ ]]
  docker pull --platform linux/amd64 "$source"
  identity=$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "org.opencontainers.image.version"}}' "$source")
  [[ $identity == "linux/amd64 $revision $version" ]] || { echo "Unexpected image identity for $source" >&2; exit 1; }
  if [[ $mode == digest-only ]]; then return 0; fi
  new_id=$(docker image inspect --format '{{.Id}}' "$source")
  if old_id=$(docker image inspect --format '{{.Id}}' "$alias" 2>/dev/null); then
    [[ $old_id == "$new_id" ]] || { echo "Refusing to replace existing $alias; use a new version" >&2; exit 1; }
  else
    docker image tag "$source" "$alias"
  fi
  printf 'Prepared %s from %s\n' "$alias" "$source"
}

stage "$hub" "$hub_name:v$version"
if [[ $hub_only != 1 ]]; then stage "$pi" "ai-proxy-hub-pi-agent:v$version"; fi
