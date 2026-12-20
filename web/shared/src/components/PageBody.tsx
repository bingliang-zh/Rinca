import type { HTMLAttributes } from 'react';
import styles from './PageBody.module.css';

export interface PageBodyProps extends HTMLAttributes<HTMLDivElement> {
  isDocument: boolean;
  variant?: 'standard' | 'canvas';
}

export function PageBody({ isDocument, variant = 'standard', className, ...props }: PageBodyProps) {
  return <div {...props} data-page-body className={[styles.pageBody, isDocument ? styles.pageBodyDocument : '', variant === 'canvas' ? styles.pageBodyCanvas : '', className ?? ''].filter(Boolean).join(' ')} />;
}
