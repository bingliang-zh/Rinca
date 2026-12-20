import { access, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Resolve the same executable the service user would run from their PATH.
export async function installedPi(platform = process.platform) {
  const windows = platform === 'win32';
  let executable;
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = windows
      ? path.resolve(directory, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json')
      : path.resolve(directory, 'pi');
    try { await access(candidate, windows ? constants.F_OK : constants.X_OK); executable = await realpath(candidate); break; }
    catch (error) { if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error; }
  }
  if (!executable) throw Error('Pi is not on the service PATH');
  const gatewayHome = path.resolve(process.env.HUB_FLEET_GATEWAY_HOME || (windows
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'HubFleetGateway')
    : path.join(os.homedir(), '.hub-fleet-gateway')));
  const relative = path.relative(gatewayHome, executable);
  if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) throw Error('Pi must be installed outside the Gateway directory');
  let directory = path.dirname(executable);
  while (true) {
    try {
      const metadata = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
      if (metadata.name === '@earendil-works/pi-coding-agent') {
        if (typeof metadata.main !== 'string' || !metadata.main) throw Error('Unsupported Pi installation');
        const sdk = await import(pathToFileURL(path.resolve(directory, metadata.main)).href);
        if (typeof sdk.createAgentSessionRuntime !== 'function' || typeof sdk.InteractiveMode !== 'function' || typeof sdk.SessionManager?.listAll !== 'function') throw Error('Unsupported Pi SDK');
        let builtinCommands = null;
        try { const native = await import(pathToFileURL(path.resolve(directory, 'dist/core/slash-commands.js')).href); if (Array.isArray(native.BUILTIN_SLASH_COMMANDS)) builtinCommands = native.BUILTIN_SLASH_COMMANDS; }
        catch { /* Pi may not expose its native command catalog in this installation. */ }
        let builtInExtensions = [];
        try { ({ builtInExtensions } = await import(pathToFileURL(path.resolve(directory, 'dist/extensions/index.js')).href)); }
        catch { /* Older Pi versions may not provide built-in extension factories. */ }
        const cliPath = windows ? path.resolve(directory, metadata.bin?.pi || 'dist/cli.js') : executable;
        return { ...sdk, cliPath, builtinCommands, builtInExtensions };
      }
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw Error('The pi executable is not a supported npm installation');
}
