export function pixelOptions(width, height) {
  return {
    failureThreshold: Math.min(32, Math.max(16, Math.round(width * height * 0.00002))),
    failureThresholdType: /** @type {const} */ ('pixel'),
    diffOptions: { threshold: 0.1, includeAA: false },
  };
}
