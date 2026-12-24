// Vitest scales its iframe to fit the outer Playwright viewport. For a
// tall element, let width constrain that scale while height grows to fit
// the entire shot. Never resize the logical story or crop the element.
export async function withCaptureViewport({ width, height, scale }, targetHeight, resize, capture) {
  if (targetHeight <= height) return capture();
  if (!(scale > 0 && scale <= 1)) throw new Error(`Invalid Vitest iframe scale: ${scale}`);
  const previous = await resize(Math.round(width * scale), Math.ceil(targetHeight * scale) + 1);
  try {
    await capture();
  } finally {
    await resize(previous.width, previous.height);
  }
}
