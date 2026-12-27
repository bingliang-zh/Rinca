// Piped into the running Hub. This process can read the same local config as
// Admin, but cannot see live in-memory device connections. Its per-device
// reachability results are diagnostics, not proof of a broken deployment.
function optional(path) {
  try { return require(path); } catch (error) {
    // Only absence of the reader itself on a legacy image is optional, not
    // missing dependencies, invalid code or initialization failures.
    if (error.code === 'MODULE_NOT_FOUND' && error.message.startsWith(`Cannot find module '${path}'`)) return null;
    throw error;
  }
}

(async () => {
  const control = optional('/app/server/dist/hardwareControl.js');
  const runtime = optional('/app/server/dist/hardwareRuntimeConfig.js');
  if (!control && !runtime && process.argv[2] === 'predeploy') {
    console.log('Skipped: this image predates the hardware runtime reader.');
    return;
  }
  if (!control?.getHardwareControlStatus || !runtime?.readHardwareConfigSection) {
    throw new Error('hardware runtime reader missing');
  }
  // Read both independently. A control-only installation still needs its
  // targets and credential files validated by getHardwareControlStatus().
  const monitor = runtime.readHardwareConfigSection('monitor');
  const configured = runtime.readHardwareConfigSection('control');
  if (!monitor && !configured) {
    console.log('Hardware runtime is not configured on this instance; no control check to run.');
    return;
  }
  const status = await control.getHardwareControlStatus();
  if (typeof status.enabled !== 'boolean' || !Array.isArray(status.targets) ||
      (!status.enabled && (configured || status.targets.length))) {
    throw new Error('invalid hardware control status');
  }
  if (!status.targets.length) {
    console.log('No optional engine service control is configured.');
    return;
  }
  let unavailable = 0;
  for (const { targetId, errorCode } of status.targets) {
    if (typeof targetId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(targetId)) throw new Error('invalid target');
    if (errorCode === 'hardware_control_timeout' || errorCode === 'hardware_control_unavailable') {
      unavailable++;
    } else if (errorCode !== null) {
      console.error(`control target ${targetId}: invalid control response or unexpected error`);
      process.exitCode = 1;
      continue;
    }
    console.log(`control target ${targetId}: ${errorCode ?? 'reachable'}`);
  }
  if (unavailable) {
    console.warn(`Warning: ${unavailable} target(s) unavailable to this probe; check live device status in Admin.`);
  } else if (!process.exitCode) {
    console.log(`Verified hardware control status for ${status.targets.length} target(s).`);
  }
})().catch(() => {
  console.error('Hardware control verification failed; private details omitted.');
  process.exitCode = 1;
});
