# Configuration ownership rules

## Keep UI-managed service configuration out of `.env`

Any configuration value that an administrator can view, edit, and save through
the UI belongs to persisted application configuration, not `.env` or
`.env.example`.

- Store UI-managed settings in the application configuration store and manage
  them through the UI/API.
- Do not add UI-managed values, including provider endpoints, deployments,
  model lists, regions, or credentials, to `.env`, `.env.example`, Compose
  environment defaults, or deployment env templates.
- Keep `.env` for process/deployment-level configuration that is not managed
  through the UI (for example listener ports, bind addresses, storage paths,
  and bootstrap secrets).
- When moving an existing value from environment configuration to UI-managed
  storage, update the owning spec and implementation together. Define migration
  and precedence behavior explicitly; never silently let `.env` override a
  value saved by an administrator.
- If a setting must remain environment-only, do not also expose it as an
  editable UI setting. If UI editing is required, make persisted UI
  configuration authoritative and remove the setting from env templates.

Before adding any key to `.env.example`, check whether the Admin UI can already
manage that setting. If it can, keep it out of the environment templates and
use the UI-backed configuration path instead.

## Test feedback loop

- After a code change, run the focused tests for the affected behavior first;
  run the full suite after focused tests pass.
- When tests fail, group failures by root cause and fix a coherent group before
  rerunning, rather than repeatedly launching the entire suite after each
  small edit.
- Keep tests isolated from process-global state: use per-test temporary data,
  restore environment variables and mocks, and avoid concurrent tests that
  share mutable module state, ports, or external resources.
- Use test-worker limits or serialize only the affected tests when parallel
  execution causes resource contention or nondeterministic failures. Prefer
  measured feedback time and stability over maximizing worker count.
