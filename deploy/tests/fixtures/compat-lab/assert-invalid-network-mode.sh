# The runtime's unprivileged node user needs its container-owned data directory.
# A bind mount owned by the CI runner would mask the expected config error with
# a SQLite permission error. Assert both the exit status and the diagnostic.
assert_invalid_network_mode() {
  local image=$1 output status=0
  shift
  output=$(docker run --rm --network=none "$@" --entrypoint node "$image" \
    --disable-warning=ExperimentalWarning dist/server.js 2>&1) || status=$?
  if [[ $status != 1 || $output != *'Startup blocked: invalid_network_mode_config:'* ]]; then
    printf 'Expected Hub to reject network mode (exit 1), got exit %s:\n%s\n' "$status" "$output" >&2
    return 1
  fi
}
