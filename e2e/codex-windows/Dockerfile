# Windows-install client for the Codex PowerShell E2E. mcr.microsoft.com/
# powershell provides a real PowerShell 7 engine (the Windows host itself runs
# powershell.exe 5.1, but every Windows-only branch we exercise here — the
# windows codexConfigProgram auth command, $PROFILE shortcuts, Read-Host
# -AsSecureString token capture and irm|iex — behaves the same on pwsh).
# The Debian PowerShell tag is amd64-only. BuildKit selects one native
# PowerShell 7.4 stage; both include Python >= 3.11 for tomllib.
FROM mcr.microsoft.com/powershell:7.4-debian-12 AS client-amd64
RUN apt-get update && apt-get install -y --no-install-recommends curl python3 \
  && rm -rf /var/lib/apt/lists/*

FROM mcr.microsoft.com/powershell:7.4-azurelinux-3.0-arm64 AS client-arm64
RUN tdnf install -y python3 && tdnf clean all

FROM client-${TARGETARCH}
RUN printf '#!/bin/sh\nexec pwsh -NoProfile "$@"\n' > /usr/local/bin/powershell \
  && chmod +x /usr/local/bin/powershell
# The base image requests a locale it never generated; the bash warning would
# pollute exec() stdout that tests parse as JSON.
ENV LC_ALL=C
