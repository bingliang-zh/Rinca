# Native onboarding: compatibility contract

Related: [device identities and network modes](../spec/63-unified-device-enrollment.md).
This is a compatibility check, not a performance test or a substitute for a GPU lab.

```text
                  Operator harness (fresh Linux user)
                  │ HTTPS: real Admin / owner APIs
                  │                    │ run the issued command via PTY
                  ▼                    ▼
            disposable Hub       systemd --user on the runner
             │          ▲              ├─ Engine daemon → fixture units A, B, worker
             │          │              └─ Fleet gateway → Pi → fixture LLM → real read
             └─ auth-on only: Headscale + Hub ingress + embedded device node
                        └─ auth-off: direct private IPv4; no Headscale
```

## Matrix and ownership

| Device / Hub mode | Linux | Windows | macOS |
| --- | --- | --- | --- |
| Engine / off | E01 | | |
| Engine / on | E04 | | |
| Fleet / off | F01 | | |
| Fleet / on | F04 | | |

Empty cells are **not** passing tests. Existing non-Linux smoke tests remain independent. Each Linux cell uses its own disposable VM, freshly built packages and new CA, Hub database, user profile and network. Run nightly or manually, never against configured developer machines or operator Hubs. The local rehearsal uses the same contracts inside a disposable Ubuntu systemd container; record that distinction in evidence. Never turn a container result into native evidence.

| Layer | Real boundary | Deliberately replaced |
| --- | --- | --- |
| Deploy / PR | Actual installer scripts, files, arguments, input and output | OS commands, download and registration fixtures; exercise failures, upgrade, retry and maintenance here |
| Device and application E2E | Real Hub, agents, network and session semantics | Container OS, deterministic models; keep recovery, isolation, routing and fault injection here |
| Platform | Native shell, service manager, deployed programs, Hub APIs, TLS and device protocols | Only the model and managed workloads; one representative path per cell |

## Operator contract

The driver executes the user-facing pipeline, not a downloaded file, reimplementation of enrollment or direct binary invocation. Validate the origin and format first. Do not put the command or answers in process arguments, test logs, or artifacts. Use a controlling terminal with bounded waits, not an input queue. Reject extra, repeated, missing or reordered questions, a nonzero exit, a missing stage, or a leaked secret. Match semantic output, not progress formatting. Check unprinted steps by their effects (digest, executable, private files, running unit, device and API snapshots). Pre-enable linger and prepare dependencies on the test VM; no sudo prompt is part of the happy path.

| Step | Engine | Fleet |
| --- | --- | --- |
| Mint | Admin creates a pending 22-character enrollment | Owner creates a pending Fleet enrollment; use the same command generator as ConnectDialog |
| Download / verify | Public script and platform binary; no prompts | Check runtime and verified release; no credential prompts |
| Exa | — | Answer `N` when the search-provider question arrives |
| Working directory | — | Supply the isolated absolute workspace at its prompt |
| Hub as local Pi provider | — | Answer `N`; fixture provider is preconfigured |
| Finish | Completion and Skill URL, no input | Embedded enrollment acknowledged, running service and maintenance hints |
| Registration | One online device, correct platform and identity | One confirmed online device with an actual gateway revision |

### Engine

1. On a clean host, mint and install. Check successful consumption and rejection of reuse. Verify systemd enablement, one process and a private pairing. Managed mode must join the real Tailnet; LAN must have no managed node.
2. Before configuring a service, require two distinct fresh hardware samples via the Hub, with valid CPU, memory, filesystem and uptime data. Do not require GPU telemetry. Check that there is no control panel or model yet.
3. Only now create three fixture services and atomically install `~/.rinca/engine/engine-services.json`. Verify the Hub discovers two LLMs and one ordinary worker, all initially stopped. Keep daemon PID and enrollment ID stable.
4. Send start A, start worker, stop A, start B, stop worker, stop B through Hub control. For each action verify the Hub state, actual device process and command receipt. Check catalog and inference for the active engine, including absence after stopping. Change the display name and observe propagation without restart.
5. Revoke via the Hub. Verify registration, endpoints, control and local registration disappear. Wait for managed node retirement. Unenrollment does not mean uninstall; clean up the test runtime separately.

### Fleet

1. Use the actual connector in a terminal. No synthetic session files. Check the installed working directory, service, owner binding, credential consumption and correct plain/managed transport.
2. Create a real session through the Hub, wait for Pi readiness and select the fixture model. Stream a deterministic reply and verify persistence via an independent read. Request a real Pi `read` tool call against a unique file in the chosen workspace. The fixture must receive that file's content as a tool result before it can answer.
3. Delete the session, retire the device and run the real uninstaller. Check local service, gateway files and remote registration are gone, while Pi and its user configuration survive.

## Evidence and failure handling

Record the cell, execution environment, ordered named checks, input labels (not raw input), elapsed time and final result. Only upload the sanitized JSON. Timeouts include the last unmet step. Never retry a mutating Hub operation merely because the observation is delayed. Always tear down owned fixtures and test-only networking, even on assertion failure. Keep the established E2E gates until the corresponding native contracts pass; do not duplicate their fault matrices in Platform.
