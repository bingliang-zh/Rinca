import {
  CODEX_AUTH_TIMEOUT_MS, CODEX_LOCAL_PROVIDER_ID, CODEX_LOCAL_PROVIDER_NAME,
  CODEX_LOCAL_CONFIG_FILE_NAME, CODEX_PREVIEW_STREAM_IDLE_TIMEOUT_MS,
  CODEX_PROD_PROVIDER_NAME, CODEX_PREVIEW_PROVIDER_NAME, defaultCodexModel,
  CODEX_DEFAULT_CONFIG_FILE_NAME, CODEX_PROD_CONFIG_FILE_NAME, CODEX_PREVIEW_CONFIG_FILE_NAME,
  CODEX_PROD_PROVIDER_ID, CODEX_PREVIEW_PROVIDER_ID, CODEX_TOKEN_FILE_NAME,
} from './codexSetup';

/** Embedded, dependency-free Python 3.11+ program shared by both installers.
 * TOML parsing is authoritative; statement boundaries are only used to retain
 * unrelated source text. Never use regular expressions to identify providers. */
export function codexConfigProgram(platform: 'unix' | 'windows', urls: { prodBaseUrl: string; previewBaseUrl: string; localBaseUrl: string }): string {
  const settings = { platform, ...urls,
    defaultConfigName: CODEX_DEFAULT_CONFIG_FILE_NAME, tokenName: CODEX_TOKEN_FILE_NAME,
    profiles: [
      { id: CODEX_PROD_PROVIDER_ID, file: CODEX_PROD_CONFIG_FILE_NAME, name: CODEX_PROD_PROVIDER_NAME, url: urls.prodBaseUrl },
      { id: CODEX_PREVIEW_PROVIDER_ID, file: CODEX_PREVIEW_CONFIG_FILE_NAME, name: CODEX_PREVIEW_PROVIDER_NAME, url: urls.previewBaseUrl },
      { id: CODEX_LOCAL_PROVIDER_ID, file: CODEX_LOCAL_CONFIG_FILE_NAME, name: CODEX_LOCAL_PROVIDER_NAME, url: urls.localBaseUrl },
    ].map((entry) => ({ ...entry, model: defaultCodexModel(entry.id) })),
    authTimeout: CODEX_AUTH_TIMEOUT_MS, idleTimeout: CODEX_PREVIEW_STREAM_IDLE_TIMEOUT_MS };
  return String.raw`import copy, datetime, json, os, pathlib, shutil, stat, sys, tempfile, uuid
import tomllib
SETTINGS = json.loads(__SETTINGS__)
HOME = pathlib.Path(sys.argv[2]).absolute()


def load(path):
    text = path.read_text(encoding="utf-8-sig") if path.exists() else ""
    try:
        return text, tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        raise ValueError("Invalid TOML in " + str(path) + "; repair it before reinstalling.") from None


def value(item):
    if isinstance(item, str):
        return json.dumps(item, ensure_ascii=True)
    if isinstance(item, bool):
        return "true" if item else "false"
    if isinstance(item, (datetime.datetime, datetime.date, datetime.time)):
        return item.isoformat()
    if isinstance(item, (int, float)):
        return str(item).lower()
    if isinstance(item, list):
        return "[" + ", ".join(value(x) for x in item) + "]"
    if isinstance(item, dict):
        return "{ " + ", ".join(value(k) + " = " + value(v) for k, v in item.items()) + " }"
    raise ValueError("Unsupported TOML value; configuration was not changed.")


def statements(text):
    # A complete valid document is checked first. Parse individual statements
    # incrementally so multiline strings/arrays cannot masquerade as tables.
    pending = ""
    context = None
    for line in text.splitlines(keepends=True):
        pending += line
        try:
            parsed = tomllib.loads(pending)
        except tomllib.TOMLDecodeError:
            continue
        stripped = pending.lstrip()
        header = stripped.startswith("[")
        if header:
            context = next(iter(parsed))
        yield pending, parsed, context, header
        pending = ""
    if pending:
        raise ValueError("Cannot safely edit configuration; configuration was not changed.")


def rewrite(text, providers, defaults):
    kept = []
    for source, parsed, context, header in statements(text):
        if providers is not None and (context == "model_providers" or (context is None and "model_providers" in parsed)):
            continue
        if (context is None and "model_catalog_json" in parsed) or (defaults is not None and (context == "features" or (context is None and any(k in parsed for k in (*defaults, "profile"))))):
            continue
        kept.append(source)
    result = "".join(kept)
    if defaults is not None:
        result = "".join(k + " = " + value(v) + "\n" for k, v in defaults.items() if k != "features") + "\n" + result
        if "features" in defaults:
            result = result.rstrip() + "\n\n[features]\n" + "".join(k + " = " + value(v) + "\n" for k, v in defaults["features"].items())
    if providers is not None:
        # Normalize only the provider-owned subtree when registration changes.
        # Inline/dotted/quoted forms retain identical parsed values.
        for name, definition in providers.items():
            result = result.rstrip() + "\n\n[model_providers." + value(name) + "]\n"
            result += "".join(value(k) + " = " + value(v) + "\n" for k, v in definition.items())
    return result


def atomic_write(path, text):
    if path.exists() and path.read_text(encoding="utf-8-sig") == text:
        return
    if path.exists():
        backup = path.with_name(path.name + ".backup." + uuid.uuid4().hex)
        shutil.copy2(path, backup)
        print("Config backup: " + str(backup))
    fd, temp = tempfile.mkstemp(prefix="." + path.name + ".", dir=path.parent)
    try:
        if path.exists():
            os.chmod(temp, stat.S_IMODE(path.stat().st_mode))
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as output:
            output.write(text)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def main():
    paths = [HOME / SETTINGS["defaultConfigName"]] + [HOME / entry["file"] for entry in SETTINGS["profiles"]]
    documents = [load(path) for path in paths]
    for path in paths:
        if path.is_symlink():
            raise ValueError("Refusing to replace symlink configuration: " + str(path))
    text, original = documents[0]
    existing = original.get("model_providers", {})
    if not isinstance(existing, dict) or any(not isinstance(v, dict) for v in existing.values()):
        raise ValueError("model_providers must contain provider tables; configuration was not changed.")
    if sys.argv[1] == "check":
        return
    choice = sys.argv[3]
    providers = copy.deepcopy(existing)
    token = str(HOME / SETTINGS["tokenName"])
    if SETTINGS["platform"] == "windows":
        # LiteralPath avoids wildcard expansion; double apostrophes escape PS literals.
        auth = {"command": "powershell", "args": ["-NoProfile", "-Command", "Get-Content -Raw -LiteralPath '" + token.replace("'", "''") + "'"]}
    else:
        auth = {"command": "/bin/cat", "args": [token]}
    auth.update(timeout_ms=SETTINGS["authTimeout"], refresh_interval_ms=0)
    for index, entry in enumerate(SETTINGS["profiles"]):
        name = entry["id"]
        definition = {"name": entry["name"], "base_url": entry["url"], "model_catalog_url": entry["url"].rstrip("/") + "/models", "wire_api": "responses", "supports_standalone_web_search": True, "auth": auth}
        if index >= 1:
            definition["stream_idle_timeout_ms"] = SETTINGS["idleTimeout"]
        if name not in providers:
            providers[name] = definition
            print("Registered shared provider: " + name)
        else:
            # Keep operator customizations, but always point discovery at the
            # Hub's live, API-key-filtered catalog.
            base_url = providers[name].get("base_url", entry["url"])
            if isinstance(base_url, str):
                providers[name]["model_catalog_url"] = base_url.rstrip("/") + "/models"
            print("Preserved existing provider settings and enabled remote model discovery: " + name)
    def profile(name):
        model = next(entry["model"] for entry in SETTINGS["profiles"] if entry["id"] == name)
        return {"model": model["slug"], "model_provider": name,
                "model_context_window": model["context_window"],
                "model_reasoning_effort": model["default_reasoning_level"],
                "model_reasoning_summary": model["default_reasoning_summary"], "web_search": "live"}
    selected = profile(SETTINGS["profiles"][int(choice) - 1]["id"]) if choice in ("1", "2", "3") else None
    if selected is not None:
        features = copy.deepcopy(original.get("features", {}))
        if not isinstance(features, dict):
            raise ValueError("features must be a table; configuration was not changed.")
        features["standalone_web_search"] = True
        selected["features"] = features
    updated = rewrite(text, providers if providers != existing else None, selected)
    expected = copy.deepcopy(original)
    expected["model_providers"] = providers
    expected.pop("model_catalog_json", None)
    if selected is not None:
        expected.pop("profile", None)
        expected.update(selected)
    if tomllib.loads(updated) != expected:
        raise ValueError("Configuration merge validation failed; configuration was not changed.")
    outputs = [updated] + ["# Shared providers are registered in config.toml.\n" + "".join(k + " = " + value(v) + "\n" for k, v in profile(name).items()) + "\n[features]\nstandalone_web_search = true\n" for name in [entry["id"] for entry in SETTINGS["profiles"]]]
    # Validate every output before replacing any config file.
    for output in outputs:
        tomllib.loads(output)
    for path, output in zip(paths, outputs):
        atomic_write(path, output)
    print("Shared providers available in " + str(paths[0]) + ". Reopen App threads after installation.")


try:
    main()
except (ValueError, OSError) as error:
    print(str(error), file=sys.stderr)
    sys.exit(1)
`.replace('__SETTINGS__', JSON.stringify(JSON.stringify(settings)));
}
