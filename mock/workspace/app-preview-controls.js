// Injected only by the isolated local preview, never imported by the app bundle.
const error = document.querySelector('#mock-error');
const toolbar = document.querySelector('#mock-controls');
new ResizeObserver(() => {
  document.documentElement.style.setProperty('--mock-controls-height', `${toolbar.getBoundingClientRect().height}px`);
}).observe(toolbar);

function bindCount(id, path) {
  const slider = document.querySelector(`#${id}`), output = document.querySelector(`#${id}-value`);
  let pending = false, touched = false, requested = Number(slider.value);
  async function update() {
    if (pending) return;
    pending = true;
    let applied;
    try {
      do {
        applied = requested;
        const response = await fetch(path, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ count: applied }),
        });
        if (!response.ok) throw new Error('Mock update failed');
      } while (applied !== requested);
      error.textContent = '';
      // Both fixture consumers use the same existing refresh signal.
      document.dispatchEvent(new Event('visibilitychange'));
    } catch { error.textContent = 'Could not update mock data. Adjust the slider to retry.'; }
    finally { pending = false; }
  }
  slider.addEventListener('input', () => {
    touched = true; requested = Number(slider.value); output.value = slider.value;
    void update();
  });
  void fetch(path).then(async response => {
    if (!response.ok) throw new Error('Mock controls unavailable');
    const { count } = await response.json();
    if (!touched) { slider.value = String(count); output.value = String(count); requested = count; }
  }).catch(() => { error.textContent = 'Mock controls unavailable. Reload to retry.'; });
}
bindCount('mock-count', '/__mock/count');
bindCount('mock-devices', '/__mock/devices');
