// A deliberately one-way fallback: only neutral ink differences inside known DOM text qualify.
const patchSize = 12;
const patchStride = 4;
// The maximum residual in a 12x12 patch, after a 1px shift and binomial blur.
// Calibrated against the reviewed two Pi replay rasters; never an image-wide budget.
const patchBudget = 3400;

export function acceptsTextRaster(before, after, reference, actual) {
  if (!reference || reference.signature !== actual?.signature) return false;
  const { width, height } = before;
  if (width !== after.width || height !== after.height) return false;
  // A reviewed second paint is exact, not an increased patch budget. It
  // still needs identical DOM evidence and only neutral text differences.
  const reviewed = Boolean(reference.reviewedPaint && reference.reviewedPaint === actual.paint);
  const a = before.data, b = after.data, patches = new Set();
  const textAt = (boxes, x, y) => boxes.some(([l, t, r, bottom]) => l <= x && x < r && t <= y && y < bottom);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4, delta = a[i] - b[i];
    const neutral = a[i + 1] - b[i + 1] === delta && a[i + 2] - b[i + 2] === delta;
    if (!neutral || a[i + 3] !== b[i + 3]) return false;
    if (!delta || (reviewed && Math.abs(delta) === 1)) continue;
    if (!textAt(reference.bounds, x, y) || !textAt(actual.bounds, x, y)) return false;
    if (reviewed) continue;
    for (let py = Math.max(0, Math.ceil((y - patchSize) / patchStride) * patchStride); py <= y + 1 && py < height; py += patchStride) {
      for (let px = Math.max(0, Math.ceil((x - patchSize) / patchStride) * patchStride); px <= x + 1 && px < width; px += patchStride) {
        patches.add(py * width + px);
      }
    }
  }
  if (reviewed) return true;
  if (!patches.size) return false;
  const clamp = (v, size) => Math.max(0, Math.min(v, size - 1));
  const blur = data => {
    const out = new Float32Array(width * height * 3);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 3;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const src = (clamp(y + dy, height) * width + clamp(x + dx, width)) * 4;
        const weight = (2 - Math.abs(dx)) * (2 - Math.abs(dy)) / 16;
        for (let c = 0; c < 3; c++) out[dst + c] += weight * data[src + c];
      }
    }
    return out;
  };
  const base = blur(a), candidate = blur(b);
  const matches = (from, to, x, y) => {
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      let error = 0;
      for (let j = y; j < Math.min(height, y + patchSize) && error <= patchBudget; j++) {
        for (let i = x; i < Math.min(width, x + patchSize); i++) {
          const p = (j * width + i) * 3, q = (clamp(j + dy, height) * width + clamp(i + dx, width)) * 3;
          error += Math.max(Math.abs(from[p] - to[q]), Math.abs(from[p + 1] - to[q + 1]), Math.abs(from[p + 2] - to[q + 2]));
        }
      }
      if (error <= patchBudget) return true;
    }
    return false;
  };
  for (const patch of patches) {
    const x = patch % width, y = Math.floor(patch / width);
    if (!matches(base, candidate, x, y) || !matches(candidate, base, x, y)) return false;
  }
  return true;
}

// Self-contained so the page-golden Playwright process can evaluate this same collector.
export function captureTextRasterFacts(target) {
  const root = target ?? document.documentElement;
  const rect = root.getBoundingClientRect();
  const clip = target ? rect : { x: 0, y: 0, right: innerWidth, bottom: innerHeight };
  const round = Math.round;
  const relative = box => [round(box.x - clip.x), round(box.y - clip.y), round(box.width), round(box.height)];
  const inClip = box => box.width > 0 && box.height > 0 && box.right > clip.x && box.bottom > clip.y
    && box.left < clip.right && box.top < clip.bottom;
  const bounds = [], visible = [], walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  // Renderers can move trailing whitespace into a separate transparent span
  // (for example around a terminal cursor) without changing what is painted.
  const inkSpan = (node, style) => node.localName === 'span' && !node.childElementCount
    && !node.matches('[role], [tabindex], [aria-label], [title]')
    && style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none'
    && style.borderWidth === '0px' && style.outlineStyle === 'none' && style.boxShadow === 'none'
    && style.textDecorationLine === 'none' && style.textShadow === 'none' && style.transform === 'none'
    && ['::before', '::after'].every(pseudo => ['none', 'normal'].includes(getComputedStyle(node, pseudo).content));
  const paint = (node, s) => [s.color, s.backgroundColor, s.backgroundImage, s.opacity,
    s.transform, s.borderColor, s.boxShadow, s.textShadow, s.fontFamily, s.fontSize, s.fontWeight,
    s.fontStyle, s.textDecoration, node.getAttribute('aria-label'), node.matches('input, textarea, select') ? node.value : null];
  let noFallback = false;
  for (let node = root; node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      const parent = node.parentElement, style = getComputedStyle(parent);
      const text = node.textContent;
      if (!text.trim() || style.visibility !== 'visible') continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const boxes = [...range.getClientRects()].filter(inClip);
      if (!boxes.length) continue;
      const ink = [];
      if (inkSpan(parent, style)) {
        // Compare ink, not how a renderer partitions a row into spans. Preserve
        // the position and style of every non-space character, even across splits.
        const appearance = paint(parent, style);
        let offset = 0;
        for (const glyph of text) {
          range.setStart(node, offset);
          offset += glyph.length;
          if (!glyph.trim()) continue;
          range.setEnd(node, offset);
          const glyphBox = range.getBoundingClientRect();
          ink.push(glyphBox);
          visible.push(['glyph', glyph, relative(glyphBox), appearance]);
        }
      } else visible.push(['text', text]);
      for (const box of ink.length ? ink : boxes) {
        const next = [Math.floor(box.left - clip.x) - 2, Math.floor(box.top - clip.y) - 2,
          Math.ceil(box.right - clip.x) + 2, Math.ceil(box.bottom - clip.y) + 2];
        const last = bounds.at(-1);
        if (last && next[1] === last[1] && next[3] === last[3] && next[0] >= last[0] && next[0] <= last[2]) {
          last[2] = Math.max(last[2], next[2]);
        } else bounds.push(next);
      }
      continue;
    }
    if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const box = node.getBoundingClientRect();
    if (!inClip(box)) continue;
    const s = getComputedStyle(node);
    if (inkSpan(node, s)) continue;
    // Do not authorize a neutral raster change when non-DOM content could overlap the text.
    if (node.matches('canvas, video, iframe, object')) noFallback = true;
    visible.push([node.localName, relative(box), ...paint(node, s)]);
  }
  return noFallback || !bounds.length ? null : {
    visible, bounds, size: [clip.right - clip.x, clip.bottom - clip.y],
  };
}
