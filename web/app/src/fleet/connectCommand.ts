// The native compatibility lab executes this same command, not a private CLI.
export function connectCommand(origin: string, token: string, windows: boolean) {
  const path = windows ? 'connect.ps1' : 'connect.sh';
  const url = `${origin}/${path}${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  return windows ? `irm '${url}' | iex` : `curl -fsSL '${url}' | bash`;
}
