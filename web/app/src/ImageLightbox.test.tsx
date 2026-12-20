// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { ImageLightbox } from './ImageLightbox';
import styles from './ImageLightbox.module.css';
import { LangProvider } from './i18n/i18n';

// Tiny 1x1 transparent PNG; the content is irrelevant, only the URL state.
const DATA =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function renderLightbox(urls: (string | null | undefined)[], activeIndex = 0, onClose = vi.fn()) {
  const view = render(
    <LangProvider>
      <ImageLightbox
        urls={urls}
        activeIndex={activeIndex}
        name={(i) => `img-${i + 1}.png`}
        alt={(i) => `Image ${i + 1}`}
        onDownload={vi.fn()}
        onClose={onClose}
      />
    </LangProvider>,
  );
  return { view, onClose };
}

describe('ImageLightbox paging (arrows / strip / dismiss)', () => {
  afterEach(() => cleanup());

  it('keeps both arrows mounted on every page and disables them at the ends', () => {
    const { view } = renderLightbox([DATA, DATA, DATA], 0);
    const prev = () => view.getByRole('button', { name: 'Previous image' }) as HTMLButtonElement;
    const next = () => view.getByRole('button', { name: 'Next image' }) as HTMLButtonElement;

    // Page 1/3: prev disabled, next enabled.
    expect(prev().disabled).toBe(true);
    expect(next().disabled).toBe(false);

    fireEvent.click(next());
    // Page 2/3: both enabled.
    expect(prev().disabled).toBe(false);
    expect(next().disabled).toBe(false);

    fireEvent.click(next());
    // Page 3/3: next disabled — the button is STILL THERE, not unmounted.
    expect(next().disabled).toBe(true);
    expect(prev().disabled).toBe(false);
  });

  it('never closes from a click on a disabled end arrow', () => {
    const { view, onClose } = renderLightbox([DATA, DATA], 0);
    const prev = view.getByRole('button', { name: 'Previous image' }) as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    fireEvent.click(prev);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('centers the arrows with the image in one stage and puts the strip under the image', () => {
    const { view } = renderLightbox([DATA, DATA, DATA], 1);
    const container = view.container;
    const root = container.firstElementChild as HTMLElement;
    const img = container.querySelector(`.${styles.image}`);
    const navPrev = container.querySelector(`.${styles.previous}`);
    const navNext = container.querySelector(`.${styles.next}`);
    const stage = container.querySelector(`.${styles.stage}`);
    const strip = container.querySelector(`.${styles.strip}`);
    const bar = container.querySelector(`.${styles.bar}`);

    // Image + arrows share the stage: one flex row, vertically centered on
    // the image (a 50%-of-overlay arrow would sit off-center).
    expect(img?.parentElement).toBe(stage);
    expect(navPrev?.parentElement).toBe(stage);
    expect(navNext?.parentElement).toBe(stage);

    // Strip: a direct child of the overlay, between stage and bar — not
    // inside the bar, so it sits directly under the image.
    expect(container.querySelector(`.${styles.bar} .${styles.strip}`)).toBeNull();
    expect(strip?.parentElement).toBe(root);
    expect(stage?.nextElementSibling).toBe(strip);
    expect(strip?.nextElementSibling).toBe(bar);
  });

  it('shows no arrows, counter or strip for a single image', () => {
    const { view } = renderLightbox([DATA]);
    expect(view.queryByRole('button', { name: 'Previous image' })).toBeNull();
    expect(view.queryByRole('button', { name: 'Next image' })).toBeNull();
    expect(view.container.querySelector(`.${styles.strip}`)).toBeNull();
    expect(view.container.querySelector(`.${styles.counter}`)).toBeNull();
  });

  it('dismisses from the root, the stage gap and the bar whitespace', () => {
    const { view, onClose } = renderLightbox([DATA, DATA], 0);
    const root = view.container.firstElementChild as HTMLElement;
    const stage = view.container.querySelector(`.${styles.stage}`) as HTMLElement;
    const strip = view.container.querySelector(`.${styles.strip}`) as HTMLElement;
    const bar = view.container.querySelector(`.${styles.bar}`) as HTMLElement;

    fireEvent.click(root);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(stage);
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(strip);
    expect(onClose).toHaveBeenCalledTimes(3);
    fireEvent.click(bar);
    expect(onClose).toHaveBeenCalledTimes(4);
  });
});
