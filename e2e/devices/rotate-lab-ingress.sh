# Called only by the isolated auth-on labs after the device is connected.
# Keep the previous node registered so a new dial cannot succeed by selecting
# the first matching tag or assuming the originally published address.
rotate_lab_ingress() {
  docker exec "$hub" bash -ec 'pid=$(cat /lab-state/ingress.pid); kill -TERM "$pid"; for i in {1..30}; do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi; sleep .2; done
    kill -KILL "$pid" 2>/dev/null || true
    mv /lab-state/ingress /lab-state/previous-ingress'
  headscale preauthkeys create --user 1 --expiration 30m --tags tag:hub > "$work/hub/ingress-key"
  spawn_ingress_with_env
  retry 90 replacement_online
}

replacement_online() {
  headscale nodes list -o json | python3 -c 'import json,sys
rows=[n for n in json.load(sys.stdin) if n.get("online") and "tag:hub" in (n.get("tags") or [])]
sys.exit(len(rows)!=1 or "100.64.0.1" in rows[0]["ip_addresses"])'
}
