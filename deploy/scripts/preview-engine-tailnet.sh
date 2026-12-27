#!/usr/bin/env bash
# Preview only. Reuse the explicitly configured Headscale; never modify its
# ingress, ACL, containers, other nodes or the host's Tailscale login.
set -euo pipefail
umask 077
phase=${1:?missing phase}
preview_url=${2:?missing Preview origin}
[[ $preview_url =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { echo 'Invalid Preview HTTPS origin' >&2; exit 1; }
value() { awk -v key="$1" 'index($0,key "=")==1 {print substr($0,length(key)+2);exit}' .env; }
fail() { printf 'Preview engine daemon: %s\n' "$*" >&2; exit 1; }
login=$(value HUB_HEADSCALE_LOGIN_URL)
api=$(value HUB_HEADSCALE_API_URL)
manage=$(value HUB_HEADSCALE_TOKEN_FILE)
hub=$(value CONTAINER_NAME)
if [[ -z $login && -z $api && -z $manage ]]; then
  [[ -z $(value HUB_ENGINE_LINK_PORT) ]] || fail 'the configured link requires a Headscale control origin and management API'
  echo 'Preview engine daemon: no managed Tailnet configured; skipping'
  if [[ $phase == preflight ]]; then echo '@ENGINE_LINK 0'; fi
  exit 0
fi
[[ $login =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ && -n $api && -n $manage && $hub =~ ^[a-zA-Z0-9_.-]+$ ]] \
  || fail 'missing or invalid Preview-only Headscale dependencies'
port=$(value HUB_ENGINE_LINK_PORT)
port=${port:-9193}
[[ $port =~ ^[1-9][0-9]{3,4}$ && $port -le 65535 ]] || fail 'invalid userspace link port'
runtime=.runtime/engine-headscale
key="$runtime/hub-link.join-key"
ingress_key="$runtime/hub-ingress.join-key"
data=server/data/hub-engine-daemon
ingress_state=$data/hub-ingress-state
case ${DEPLOY_ENV-preview} in
  preview)
    headscale=$(value HUB_HEADSCALE_PREVIEW_CONTAINER)
    headscale=${headscale:-"$hub-headscale"}
    [[ $hub == *preview* && $headscale == *preview* ]] || fail 'expected Preview containers' ;;
  prod)
    headscale=$(value HEADSCALE_CONTAINER_NAME)
    [[ $hub == ai-proxy-hub && $headscale != *preview* && -n $(value HUB_DEVICE_LISTEN_PORT) && -n $(value HUB_HEADSCALE_HUB_TAG) ]] || fail 'expected an existing production ingress'
    [[ $phase == preflight || ( $phase == prepare && -n ${5:-} ) || ( $phase == verify && -n ${3:-} ) ]] || fail 'production requires a verified ingress fingerprint' ;;
  *) fail 'unknown deployment target' ;;
esac
[[ $headscale =~ ^[a-zA-Z0-9_.-]+$ && $headscale != "$hub" ]] || fail 'invalid Headscale container'

ingress_fingerprint() {
  [[ -s $data/hub-instance-id && -s $ingress_state/tailscaled.state ]] ||
    fail 'missing persisted Hub ingress; restore the instance before upgrading'
  docker exec "$headscale" headscale nodes list -o json | python3 -c '
import hashlib,ipaddress,json,re,sys
identity,tag=sys.argv[1:]
if not re.fullmatch(r"[0-9a-f-]{36}",identity): sys.exit("invalid Hub instance ID")
rows=[n for n in json.load(sys.stdin) if n.get("name")=="compat-"+identity and n.get("online") and tag in (n.get("tags") or [])]
if len(rows)!=1: sys.exit("expected one online Preview ingress")
n=rows[0]
ips=[a for a in n.get("ip_addresses",[]) if ipaddress.ip_address(a) in ipaddress.ip_network("100.64.0.0/10")]
if len(ips)!=1 or not n.get("id") or not n.get("machine_key"): sys.exit("invalid ingress node identity")
print(hashlib.sha256(json.dumps([identity,n["id"],n["machine_key"],ips]).encode()).hexdigest())
' "$(<"$data/hub-instance-id")" "${ingress_tag:-tag:preview-hub}"
}
ingress_tag=$(value HUB_HEADSCALE_HUB_TAG)

preflight() {
  curl --proto '=https' -fsS --max-time 12 "$login/key?v=130" \
    | python3 -c 'import json,sys; assert json.load(sys.stdin).get("publicKey")' \
    || fail 'Headscale HTTPS is not ready; check the external ingress and certificate before deploying'
  # Probe the same private management endpoint the old running Hub uses.
  docker exec "$hub" node -e '
    const fs = require("node:fs");
    const [url,file] = process.argv.slice(1);
    (async () => {
      const r = await fetch(url + "/api/v1/node", {headers:{Authorization:"Bearer "+fs.readFileSync(file,"utf8").trim()},redirect:"error",signal:AbortSignal.timeout(6000)});
      if (!r.ok) process.exitCode=1;
    })().catch(() => { process.exitCode=1; });' "$api" "$manage" \
    || fail 'Preview cannot reach its configured private Headscale management API'
  if [[ -n $(value HUB_DEVICE_LISTEN_PORT) ]]; then
    local before
    before=$(ingress_fingerprint) || fail 'cannot verify current Preview ingress; no replacement attempted'
    echo "@INGRESS $before"
  elif [[ ! -s "$data/hub-link-state/tailscaled.state" && ! -s $key ]]; then
    local actual
    # Inspect the same Headscale over the former Hub private API and over
    # the configured container CLI. Match the existing node inventory
    # before granting access in a similarly named container.
    actual=$(docker exec "$headscale" headscale nodes list -o json) || fail 'configured Preview Headscale is not running'
    printf '%s' "$actual" | python3 -c 'import json,sys; assert isinstance(json.load(sys.stdin),list)' \
      || fail 'configured Preview Headscale did not return its node inventory'
    # A match by immutable public machine keys is sufficient even if devices
    # are offline; the empty-Tailnet case must be explicitly provisioned first.
    printf '%s' "$actual" | docker exec -i "$hub" node -e '
      const fs=require("node:fs"); const [url,file]=process.argv.slice(1);
      (async()=>{ const cli=JSON.parse(fs.readFileSync(0,"utf8"));
        const r=await fetch(url+"/api/v1/node",{headers:{Authorization:"Bearer "+fs.readFileSync(file,"utf8").trim()},redirect:"error",signal:AbortSignal.timeout(6000)});
        if(!r.ok) throw 0;
        const keys=new Set(((await r.json()).nodes ?? []).map(n=>n.machineKey ?? n.machine_key).filter(Boolean));
        if (!cli.some(n=>keys.has(n.machine_key ?? n.machineKey))) throw 0;
      })().catch(()=>{process.exitCode=1});' "$api" "$manage" \
      || fail 'the local Headscale container could not be matched to the Preview management API'
  fi
  echo 'Preview engine daemon: existing Headscale HTTPS and private management API verified'
  echo '@ENGINE_LINK 1'
}

set_env() {
  local name=$1 val=$2
  python3 - "$name" "$val" <<'PY'
import os,sys,tempfile
from pathlib import Path
name,value=sys.argv[1:]
p=Path('.env')
lines=[line for line in p.read_text().splitlines() if not line.startswith(name+'=')]
fd,temp=tempfile.mkstemp(prefix='.env.engine-', dir='.')
with os.fdopen(fd,'w') as file:
    file.write('\n'.join(lines+[name+'='+value])+'\n')
os.replace(temp,p)
PY
}

prepare() {
  local stage=${3:?missing artifact stage} expected=${4:?missing revision}
  [[ $stage =~ ^\.engine-installers\.[0-9]{8}T[0-9]{6}Z-[0-9]+$ && $expected =~ ^[a-f0-9]{40}$ ]] || fail 'invalid artifact stage'
  local src="$stage" file
  if [[ -n ${5:-} ]]; then
    [[ -s $data/hub-instance-id && -s $ingress_state/tailscaled.state ]] || fail 'ingress state disappeared during upgrade; refusing to issue a new admission'
  fi
  [[ $(<"$src/revision") == "$expected" && $(git rev-parse HEAD) == "$expected" ]] || fail 'installer build revision does not match Preview'
  (cd "$src" && sha256sum --strict -c SHA256SUMS RAW_SHA256SUMS) || fail 'installer checksum verification failed'
  install -d -m 0700 "$data" "$runtime"
  local backup
  backup=$(mktemp -d "$runtime/installers-before.XXXXXXXX")
  for file in hub-engine-daemon-{linux,darwin}-{amd64,arm64} hub-engine-daemon-windows-{amd64,arm64}.exe; do
    if [[ -f "$data/$file" ]]; then cp -a -- "$data/$file" "$backup/"; fi
    install -m 0755 "$src/$file" "$data/.$file.next"
    mv -f -- "$data/.$file.next" "$data/$file"
    install -m 0644 "$src/$file.gz" "$data/.$file.gz.next"
    mv -f -- "$data/.$file.gz.next" "$data/$file.gz"
    printf 'Preview installer %s: %s raw -> %s gzip\n' "$file" \
      "$(wc -c < "$data/$file" | tr -d ' ')" "$(wc -c < "$data/$file.gz" | tr -d ' ')"
  done
  if [[ -n $(value HUB_DEVICE_LISTEN_PORT) ]]; then
    echo 'Preview engine daemon: the ingress carries the link; no separate admission'
  elif [[ ! -s "$data/hub-link-state/tailscaled.state" && ! -s $key ]]; then
    local user tag staged_key
    user=$(value HUB_ENGINE_LINK_HUB_USER_ID)
    user=${user:-$(value HUB_HEADSCALE_USER_ID)}
    tag=$(value HUB_ENGINE_LINK_HUB_TAG)
    tag=${tag:-tag:preview-hub}
    [[ $user =~ ^[1-9][0-9]*$ && $tag =~ ^tag:[a-z][a-z0-9-]*$ ]] || fail 'invalid Hub link user or tag'
    staged_key=$(mktemp "$runtime/.hub-link.XXXXXXXX")
    if ! docker exec "$headscale" headscale preauthkeys create --user "$user" --tags "$tag" --expiration 30m > "$staged_key" 2>/dev/null \
      || ! grep -Eq '^[A-Za-z0-9_-]{24,256}$' "$staged_key"; then
      rm -f -- "$staged_key"
      fail 'could not issue a short-lived Hub-tagged key on the existing Preview Tailnet'
    fi
    mv -f -- "$staged_key" "$key"
    echo 'Preview engine daemon: bootstrap admission staged for the existing Tailnet'
  else
    echo 'Preview engine daemon: preserving link identity or previous pending admission'
  fi
  # Spec 63: when the device-surface ingress is configured it carries the
  # Hub's one and only tailnet node (the loopback link rides the same node),
  # so the ingress node needs its own single admission on the Hub tag.
  if [[ -n $(value HUB_DEVICE_LISTEN_PORT) ]]; then
    if [[ -z ${5:-} && ! -s "$ingress_state/tailscaled.state" && ! -s $ingress_key ]]; then
      local iuser itag
      iuser=$(value HUB_ENGINE_LINK_HUB_USER_ID)
      iuser=${iuser:-$(value HUB_HEADSCALE_USER_ID)}
      itag=$(value HUB_ENGINE_LINK_HUB_TAG)
      itag=${itag:-tag:preview-hub}
      [[ $iuser =~ ^[1-9][0-9]*$ && $itag =~ ^tag:[a-z][a-z0-9-]*$ ]] || fail 'invalid Hub ingress user or tag'
      staged_key=$(mktemp "$runtime/.hub-ingress.XXXXXXXX")
      if ! docker exec "$headscale" headscale preauthkeys create --user "$iuser" --tags "$itag" --expiration 30m > "$staged_key" 2>/dev/null \
        || ! grep -Eq '^[A-Za-z0-9_-]{24,256}$' "$staged_key"; then
        rm -f -- "$staged_key"
        fail 'could not issue a Hub-tagged key for the device-surface ingress'
      fi
      mv -f -- "$staged_key" "$ingress_key"
      echo 'Preview device ingress: bootstrap admission staged'
    else
      echo 'Preview device ingress: preserving node identity or previous pending admission'
    fi
    set_env HUB_INGRESS_JOIN_KEY_FILE /run/engine-headscale/hub-ingress.join-key
  fi
  set_env HUB_ENGINE_LINK_PORT "$port"
  set_env HUB_ENGINE_LINK_BOOTSTRAP_ORIGIN "$preview_url"
  set_env HUB_ENGINE_LINK_JOIN_KEY_FILE /run/engine-headscale/hub-link.join-key
  rm -rf -- "$src"
  echo "Preview engine daemon: verified installer artifacts for $expected; prior binaries: $backup"
}

verify() {
  # The Hub's ingress and engine-data link share one embedded node. The old
  # probe expected a synthetic /ready route that the pinned TCP proxy does
  # not expose; verify the actual joined Headscale node instead.
  local expected=${1:-} current='' i
  for i in {1..20}; do
    if current=$(ingress_fingerprint 2>/dev/null); then break; fi
    sleep 2
  done
  [[ $current =~ ^[0-9a-f]{64}$ ]] || fail 'the ingress did not rejoin the Preview Headscale'
  [[ -z $expected || $current == "$expected" ]] || fail 'Preview ingress identity or IP changed during deployment'
  rm -f -- "$key"
  docker exec -i "$hub" node - "$preview_url" <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {createEngineEnrollment,revokeEngineEnrollment}=require('/app/server/dist/engineEnroll.js');
const https = new URL(process.argv[2]);
(async()=>{
  const {id,token}=createEngineEnrollment('deploy-readiness');
  try {
    const get=(p,method='GET',headers={})=>fetch(`http://127.0.0.1:4000/${p}`,{
      method, headers:{Host:https.host,'X-Forwarded-Proto':'https',...headers},redirect:'error',signal:AbortSignal.timeout(6000)});
    const result=await get('engine/enroll.sh');
    assert.equal(result.status,200);
    const script=await result.text();
    assert(!script.includes(token) && script.includes('runtime-stage'));
    const context=await get('engine/enroll/context','POST',{Authorization:`Bearer ${token}`});
    assert.equal(context.status,200);
    const registration=await context.json();
    assert(registration.hubInstanceId && registration.enrollmentId === id);
    for (const os of ['linux','darwin','windows']) for (const arch of ['amd64','arm64']) {
      const r=await get(`engine/binary?os=${os}&arch=${arch}`,'HEAD');
      assert.equal(r.status,200);
      const path=`/app/server/data/hub-engine-daemon/hub-engine-daemon-${os}-${arch}${os==='windows'?'.exe':''}`;
      const artifact=fs.existsSync(path+'.gz') ? path+'.gz' : path;
      assert.equal(Number(r.headers.get('content-length')),fs.statSync(artifact).size);
      assert.equal(r.headers.get('x-engine-artifact-sha256'), require('node:crypto').createHash('sha256').update(fs.readFileSync(artifact)).digest('hex'));
    }
  } finally { await revokeEngineEnrollment(id); }
})().catch(()=>{console.error('Preview engine-daemon installer verification failed');process.exitCode=1});
JS
  echo 'Preview engine daemon: linked, managed installer and all six binaries verified'
}

case "$phase" in
  preflight) preflight ;;
  prepare) prepare "$@" ;;
  verify) verify "${3:-}" ;;
  *) fail 'unknown deployment phase' ;;
esac
