# Shared by the real auth-on and LAN labs. The caller provides hub_request,
# act_as_device, retry, device, work, and (for auth-on) api_key.
service_state() {
  hub_request /admin/api/hardware/control | python3 -c '
import json, sys
items = json.load(sys.stdin)["targets"]
if len(items) != 1 or items[0].get("errorCode"): sys.exit(1)
rows = items[0].get("panel", {}).get("rows", [])
states = {r["id"]:r["state"] for r in rows if not r.get("error")}
sys.exit(0 if states == {"glm":sys.argv[1], "dsv41":sys.argv[2]} else 1)' "$1" "$2"
}

service_action() {
  local code
  code=$(hub_request "/admin/api/hardware/control/$target_id" -H 'Content-Type: application/json' \
    -d "{\"service\":{\"id\":\"$1\",\"action\":\"$2\"}}" -o /dev/null -w '%{http_code}')
  [[ $code == 202 ]] || { echo "Unexpected $1 $2 HTTP $code" >&2; return 1; }
}

infer() {
  local model=${1:-GLM-5.3-Flash-EXL3} code
  local headers=()
  if [[ -n ${api_key:-} ]]; then headers=(-H "Authorization: Bearer $api_key"); fi
  code=$(act_as_device curl -sS --max-time 20 "${headers[@]+"${headers[@]}"}" -H 'Content-Type: application/json' \
    -d "{\"model\":\"$model\",\"messages\":[{\"role\":\"user\",\"content\":\"fixture\"}]}" \
    -o /lab-work/inference.json -w '%{http_code}' https://compat-hub.test:4443/api/self-host/v1/chat/completions) || return 1
  [[ $code == 200 ]] || { echo "Inference $model HTTP $code" >&2; return 1; }
  python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); assert r["model"] == sys.argv[2] and r["choices"][0]["message"]["content"] == "fixture"' "$work/dev/inference.json" "$model"
}

configure_idle_engine() {
  # No engine or service config should be required to redeem the token.
  local unit=$1 before
  before=$(act_as_device systemctl --user show "$unit" -p MainPID --value)
  [[ $before =~ ^[1-9][0-9]*$ ]]
  hub_request /admin/api/hardware/control | python3 -c 'import json,sys; assert not json.load(sys.stdin)["targets"]'
  act_as_device sh -ec 'umask 077; cd "$HOME/.rinca/engine";
    cp /lab-fixtures/engine-services.json .new; mv .new engine-services.json'
  retry 30 service_state stopped stopped || { echo 'No idle service panel after config write' >&2; return 1; }
  hub_request /admin/api/providers/self-host/endpoints | python3 -c '
import json, sys, urllib.parse
paths = [urllib.parse.urlsplit(row["baseUrl"]).path for row in json.load(sys.stdin)]
assert sorted(paths) == ["/services/dsv41", "/services/glm"], paths'
  [[ $(act_as_device systemctl --user show "$unit" -p MainPID --value) == "$before" ]]
  target_id=$(hub_request /admin/api/hardware/control | python3 -c 'import json,sys; print(json.load(sys.stdin)["targets"][0]["targetId"])')
  service_action glm start
  retry 20 service_state running stopped
  retry 20 infer
}

exercise_service_routes() {
  local second=DeepSeek-V4.1-Flash-1017
  service_action glm stop
  retry 20 service_state stopped stopped
  if infer; then echo 'GLM remained callable after stopping' >&2; return 1; fi
  service_action dsv41 start
  retry 20 service_state stopped running
  retry 20 infer "$second" || { echo 'Second engine never served its model' >&2; return 1; }
  service_action dsv41 stop
  retry 20 service_state stopped stopped
  if infer "$second"; then echo 'DeepSeek remained callable after stopping' >&2; return 1; fi
  service_action glm start
  retry 20 service_state running stopped
  retry 20 infer || { echo 'GLM did not recover' >&2; return 1; }
  echo 'Hot-loaded services and verified independent service routes and model lifecycle'
}
