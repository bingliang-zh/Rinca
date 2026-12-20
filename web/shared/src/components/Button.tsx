import type { ButtonHTMLAttributes } from 'react';
import styles from './Button.module.css';

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger';
export type ButtonSize = 'md' | 'sm' | 'xs';

const variantStyles: Record<ButtonVariant, string | undefined> = {
  primary: styles.uiButtonPrimary,
  secondary: undefined,
  outline: styles.uiButtonOutline,
  ghost: styles.uiButtonGhost,
  danger: styles.uiButtonDanger,
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  textCase?: 'uppercase' | 'none';
  'data-tooltip'?: string;
}

/** Shared action button primitive for app and admin surfaces. */
export function Button({
  variant = 'secondary',
  size = 'md',
  textCase = size === 'xs' ? 'none' : 'uppercase',
  className = '',
  type = 'button',
  title,
  'data-tooltip': hint = title,
  ...props
}: ButtonProps) {
  const classes = [styles.uiButton, variantStyles[variant], size === 'sm' ? styles.uiButtonSm : size === 'xs' ? styles.uiButtonXs : '', textCase === 'none' ? styles.noCase : '', className]
    .filter(Boolean)
    .join(' ');
  // Stable slot for consumer layout rules; visual styles remain private.
  return <button {...props} type={type} className={classes} data-ui-button="" data-tooltip={hint} />;
}
