# Target GitHub Copilot Subscription Auth

Status: Implemented target design; covered by the Copilot auth and Admin route tests.

## Scope

`copilot` remains the GitHub Copilot provider, but its GitHub OAuth device flow
is managed from the authenticated Admin dashboard instead of requiring a fresh
interactive `setup.ts` run. Existing `credentials.json` files and their saved
`githubToken` values remain valid.

TARGET: The Copilot catalog and provider routes become available when saved
Copilot credentials exist. Without credentials, the Admin UI omits provider
status, settings, and preflight account checks.

This is a single-operator integration. The browser receives only device-login
instructions and sanitized status; GitHub OAuth tokens stay in the server data
file and are never returned to public API callers.

## Device Login

Admin starts the GitHub OAuth device flow with the existing Copilot OAuth client:

1. `POST https://github.com/login/device/code` with `client_id` and `scope=read:user`.
2. Display GitHub's `verification_uri` and `user_code` in the Admin UI.
3. Poll `POST https://github.com/login/oauth/access_token` at GitHub's returned
   interval using `authorization_pending` and `slow_down` semantics.
4. Fetch the Copilot plan from `https://api.github.com/copilot_internal/user`.
5. Atomically update only `githubToken` and `copilotPlan` in `credentials.json`.

The server records `pending`, `connected`, `error`, and `disconnected` state in
memory. Disconnect clears the saved GitHub token and Copilot plan while
preserving Admin credentials and session state.

## Admin API

All routes require an Admin session. POST and DELETE also require the existing
Admin CSRF header:

| Method | Route | Behavior |
| --- | --- | --- |
| `POST` | `/admin/api/providers/copilot/login` | Starts or reuses the device login. |
| `GET` | `/admin/api/providers/copilot/login` | Returns sanitized login status. |
| `DELETE` | `/admin/api/providers/copilot/login` | Disconnects Copilot. |

The status may include `verificationUrl`, `userCode`, `copilotPlan`, and an
error message, but never `githubToken`.

## Provider Behavior

The existing Copilot token exchange, Copilot `/models` catalog, provider
priority, and native forwarding remain unchanged. A successful Admin login
invalidates in-memory token/model caches so the next provider check uses the
new GitHub credential.
