# Test-only BASH_ENV hook: kill the actual installer process at a stage
# boundary. The real script, systemd, Hub and Headscale are left intact.
compat_lab_cut() {
  case ${COMPAT_LAB_CUT:-} in
    binary) [[ $BASH_COMMAND != 'chmod 0700 "$scratch"' ]] || kill -KILL "$BASHPID" ;;
    host-ready) [[ $BASH_COMMAND != '"$binary" managed-stage' ]] || kill -KILL "$BASHPID" ;;
    service-start) [[ $BASH_COMMAND != 'systemctl --user enable --now hub-engine-daemon-managed.service' ]] || kill -KILL "$BASHPID" ;;
  esac
  return 0
}
trap compat_lab_cut DEBUG
