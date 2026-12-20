// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import MenuItem from '@mui/material/MenuItem';
import { createRef, useState } from 'react';
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { AttachmentRemove, ChatTextArea, SquareSelect, SquareTextArea, SquareTextField } from '../../shared/src/components/SquareControls';
import styles from '../../shared/src/components/SquareControls.module.css';
import { Button } from '../../shared/src/components/Button';
import buttonStyles from '../../shared/src/components/Button.module.css';

afterEach(cleanup);

it('keeps the shared select module styling while changing options', () => {
  function Harness() {
    const [value, setValue] = useState('one');
    return <SquareSelect value={value} onChange={setValue}>
      <MenuItem value="one">One</MenuItem><MenuItem value="two">Two</MenuItem>
    </SquareSelect>;
  }
  render(<Harness />);
  const control = screen.getByRole('combobox');
  expect(control.closest(`.${styles.select}`)).toBeTruthy();
  fireEvent.mouseDown(control);
  expect(screen.getByRole('listbox').closest('.square-menu-paper')).toBeTruthy();
  const globalCss = readFileSync(new NodeURL('../../shared/src/styles.module.css', import.meta.url), 'utf8');
  expect(globalCss).toMatch(/:global\(\.square-menu-paper \.MuiButtonBase-root\)\s*\{[^}]*color:\s*var\(--text\)/);
  fireEvent.click(screen.getByRole('option', { name: 'Two' }));
  expect(control.textContent).toBe('Two');
});

it('keeps the module-styled text field editable and forwards its root ref', () => {
  const ref = createRef<HTMLDivElement>();
  const changed = vi.fn();
  render(<SquareTextField ref={ref} inputProps={{ 'aria-label': 'Name' }} onChange={changed} />);
  const input = screen.getByRole('textbox', { name: 'Name' });
  expect(ref.current?.classList.contains(styles.textField)).toBe(true);
  fireEvent.change(input, { target: { value: 'sample' } });
  expect(changed).toHaveBeenCalledOnce();
});

it('keeps both multiline controls editable and module-styled', () => {
  const changed = vi.fn();
  render(<><SquareTextArea multiline inputProps={{ 'aria-label': 'Prompt' }} onChange={changed} />
    <ChatTextArea multiline inputProps={{ 'aria-label': 'Message' }} onChange={changed} /></>);
  for (const [name, css] of [['Prompt', styles.textArea], ['Message', styles.chatArea]]) {
    const input = screen.getByRole('textbox', { name });
    expect(input.closest(`.${css}`)).toBeTruthy();
    fireEvent.change(input, { target: { value: 'hello' } });
  }
  expect(changed).toHaveBeenCalledTimes(2);
});

it('leaves disabled select icons to the MUI disabled color', () => {
  render(<SquareSelect value="one" disabled onChange={() => {}}><MenuItem value="one">One</MenuItem></SquareSelect>);
  expect(screen.getByRole('combobox').getAttribute('aria-disabled')).toBe('true');
  const css = readFileSync(new NodeURL('../../shared/src/components/SquareControls.module.css', import.meta.url), 'utf8');
  expect(css).toContain('.select.select svg:not(:global(.Mui-disabled))');
});

it('renders the module-styled attachment removal button and handles clicks', () => {
  const remove = vi.fn();
  render(<AttachmentRemove aria-label="Remove image" onClick={remove}>×</AttachmentRemove>);
  const button = screen.getByRole('button', { name: 'Remove image' });
  expect(button.classList.contains(styles.attachmentRemove)).toBe(true);
  fireEvent.click(button);
  expect(remove).toHaveBeenCalledOnce();
});

it('keeps button variants, tooltip, disabled state, and click behavior', () => {
  const action = vi.fn();
  render(<><Button variant="primary" size="sm" title="Run task" onClick={action}>Run</Button>
    <Button size="xs">Tiny</Button>
    <Button size="xs" textCase="uppercase">Upper</Button>
    <Button variant="danger" disabled>Stop</Button></>);
  const run = screen.getByRole('button', { name: 'Run' });
  expect(run.classList.contains(buttonStyles.uiButton)).toBe(true);
  expect(run.getAttribute('data-tooltip')).toBe('Run task');
  const tiny = screen.getByRole('button', { name: 'Tiny' });
  expect(tiny.classList.contains(buttonStyles.uiButtonXs)).toBe(true);
  expect(tiny.classList.contains(buttonStyles.noCase)).toBe(true);
  expect(screen.getByRole('button', { name: 'Upper' }).classList.contains(buttonStyles.noCase)).toBe(false);
  fireEvent.click(run);
  expect(action).toHaveBeenCalledOnce();
  expect((screen.getByRole('button', { name: 'Stop' }) as HTMLButtonElement).disabled).toBe(true);
});

it('keeps page-level button overrides stronger than shared variant rules', () => {
  const read = (path: string) => readFileSync(new NodeURL(path, import.meta.url), 'utf8');
  const chat = read('./Chat.module.css');
  const agent = read('./harness/agent.module.css');
  expect(chat.match(/\.chat-controls \.chat-params-toggle\.chat-params-toggle\)/g)).toHaveLength(2);
  expect(agent).toContain('.agent-context-control .agent-context-button.agent-context-button)');
  expect(agent).toContain('.agent-context-control .agent-context-button.agent-context-button:hover:not(:disabled)');
});
