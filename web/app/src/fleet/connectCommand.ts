// The native compatibility lab executes this same command, not a private CLI.
export function connectCommand(origin: string, token: string, windows: boolean) {
  return windows
    ? `$env:TOKEN='${token}'; irm '${origin}/fleet/enroll.ps1' | iex`
    : `curl -fsSL '${origin}/fleet/enroll.sh' | TOKEN='${token}' bash`;
}
