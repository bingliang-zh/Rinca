// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button, TooltipLayer } from '@hub/shared';

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('shared instant tooltips', () => {
  it('opens on the first hover event without advancing any timer', () => {
    vi.useFakeTimers();
    render(<><TooltipLayer /><button data-tooltip="Immediate hint"><span>Action</span></button></>);
    fireEvent.mouseOver(screen.getByText('Action'));
    expect(screen.getByRole('tooltip').textContent).toBe('Immediate hint');
    fireEvent.mouseOut(screen.getByText('Action'), { relatedTarget: document.body });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('opens immediately on focus, preserves existing descriptions, and closes on Escape', () => {
    render(<><TooltipLayer /><button data-tooltip="Focus hint" aria-describedby="existing">Action</button></>);
    const button = screen.getByRole('button');
    fireEvent.focus(button);
    const tooltip = screen.getByRole('tooltip');
    expect(button.getAttribute('aria-describedby')?.split(' ')).toEqual(['existing', tooltip.id]);
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(button.getAttribute('aria-describedby')).toBe('existing');
  });

  it('describes the focused control when its tooltip belongs to a wrapper', () => {
    render(<><TooltipLayer /><span data-tooltip="Switch hint"><button>Switch</button></span></>);
    const button = screen.getByRole('button');
    fireEvent.focus(button);
    expect(button.getAttribute('aria-describedby')).toBe(screen.getByRole('tooltip').id);
  });

  it('keeps the same hint while moving between descendants and closes on blur', () => {
    render(<><TooltipLayer /><button data-tooltip="Parent hint"><span>One</span><span>Two</span></button></>);
    const button = screen.getByRole('button');
    fireEvent.mouseOver(screen.getByText('One'));
    fireEvent.mouseOut(screen.getByText('One'), { relatedTarget: screen.getByText('Two') });
    expect(screen.getByRole('tooltip').textContent).toBe('Parent hint');
    fireEvent.mouseOut(button, { relatedTarget: document.body });
    fireEvent.focus(button);
    fireEvent.blur(button);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('updates a changing hint and removes it when its anchor unmounts', async () => {
    const view = render(<><TooltipLayer /><button data-tooltip="Before">Action</button></>);
    fireEvent.mouseOver(screen.getByRole('button'));
    view.rerender(<><TooltipLayer /><button data-tooltip="After">Action</button></>);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('tooltip').textContent).toBe('After');
    view.rerender(<TooltipLayer />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('portals outside clipped content and closes on scrolling', () => {
    const view = render(<div style={{ overflow: 'hidden' }}><TooltipLayer /><button data-tooltip="Visible hint">Action</button></div>);
    fireEvent.mouseOver(screen.getByRole('button'));
    expect(view.container.contains(screen.getByRole('tooltip'))).toBe(false);
    fireEvent.scroll(view.container);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('does not describe disabled controls', () => {
    render(<><TooltipLayer /><button type="button" disabled data-tooltip="Unavailable hint">Stop</button></>);
    fireEvent.mouseOver(screen.getByRole('button'));
    fireEvent.focus(screen.getByRole('button'));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('shows shared button hints without emitting browser-delayed titles', () => {
    render(<><TooltipLayer /><Button title="Native button hint">Native</Button><Button variant="outline" title="Outline button hint">Outline</Button></>);
    for (const [name, hint] of [['Native', 'Native button hint'], ['Outline', 'Outline button hint']]) {
      const button = screen.getByRole('button', { name });
      expect(button.hasAttribute('title')).toBe(false);
      fireEvent.mouseOver(button);
      expect(screen.getByRole('tooltip').textContent).toBe(hint);
    }
  });
});
