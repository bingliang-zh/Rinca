// Runs inside the Hub container against its own instance-owned runtime mount.
// Never print tokens, agent origins, or response bodies.
//
// The Hardware Control Panel has two independently optional sections in one
// runtime file, and that file is instance-owned rather than deployed. A release
// can have telemetry without any service controls. This check runs the same reader and the
// same status path the Admin UI uses, so it reports what the panel will show.
//
// The pre-deploy call runs against the image that is still running, which can
// predate these modules. A check cannot be stronger than the image it asks, so
// an image without them reports a skip; the post-deploy call always runs
// against the new image and is strict.
function optional(id) {
  try { return require(id); } catch { return null; }
}

(async () => {
  const control = optional('/app/server/dist/hardwareControl.js');
  const runtime = optional('/app/server/dist/hardwareRuntimeConfig.js');
  if (!control || !control.getHardwareControlStatus || !runtime || !runtime.readHardwareConfigSection) {
    console.log('Skipped: this image predates the hardware runtime reader.');
    return;
  }
  if (!runtime.readHardwareConfigSection('monitor')) {
    console.log('Hardware runtime is not configured on this instance; no control check to run.');
    return;
  }
  const status = await control.getHardwareControlStatus();
  if (!status.enabled || status.targets.length === 0) {
    console.log('No optional engine service control is configured.');
    return;
  }
  const broken = status.targets.filter((target) => target.errorCode !== null);
  for (const target of status.targets) {
    console.log(`control target ${target.targetId}: ${target.errorCode ?? 'reachable'}`);
  }
  if (broken.length > 0) {
    console.error(`Hardware control is configured but ${broken.length} target(s) are unreachable.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Verified hardware control status for ${status.targets.length} target(s).`);
})().catch(() => {
  console.error('Hardware control verification failed; private details omitted.');
  process.exitCode = 1;
});
