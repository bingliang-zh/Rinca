import type { Request, Response } from 'express';
import type { StatsFilter } from './stats';

/** Reject ambiguous provider selectors rather than silently broadening scope. */
export function readUsageProvider(req: Request, res: Response): Pick<StatsFilter, 'provider' | 'providerIsNull'> | null {
  const provider = req.query.provider;
  const isNull = req.query.providerIsNull;
  if ((provider !== undefined && (typeof provider !== 'string' || !provider))
    || (isNull !== undefined && isNull !== '1')
    || (provider !== undefined && isNull !== undefined)) {
    res.status(400).json({ error: 'Invalid usage provider filter.' });
    return null;
  }
  return { ...(typeof provider === 'string' ? { provider } : {}), ...(isNull === '1' ? { providerIsNull: true } : {}) };
}
