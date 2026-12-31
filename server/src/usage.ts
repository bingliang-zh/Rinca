import { paths, pathBase } from './paths';
import { Router, Request, Response } from 'express';
import { byModel, dailyPerf, fromMsForDays, perfPoints, recent, summary, type UsageSurface } from './stats';
import { usageJob } from './usageJobs';
import { readUsageProvider } from './usageProviderFilter';

const router = Router();
router.use(pathBase.usage, (req, res, next) => {
  const identity = readUsageProvider(req, res);
  if (identity === null) return;
  res.locals.usageProvider = identity;
  next();
});
const USAGE_SURFACES = new Set<UsageSurface>(['llm', 'img-gen', 'comfyui']);

function readSurface(req: Request, res: Response): UsageSurface | undefined | null {
  const raw = req.query.surface;
  if (raw === undefined) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value === 'string' && USAGE_SURFACES.has(value as UsageSurface)) {
    return value as UsageSurface;
  }
  res.status(400).json({ error: 'Invalid usage surface.' });
  return null;
}

/** Clamped days selector value (1..365, default 30 for legacy callers). */
function readDays(req: Request): number {
  return Math.min(Math.max(parseInt(String(req.query.days ?? '30'), 10) || 30, 1), 365);
}

/** Model filter: empty/absent means "all models". */
function readModel(req: Request): string | undefined {
  const raw = req.query.model;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Per-user usage routes. All requests are scoped to req.apiKey.id; the user
 * cannot widen the scope. apiKeyAuth runs upstream in server.ts before this
 * router is mounted.
 *
 * The `days` + `model` selectors apply to every data source on the page
 * (summary cards, by-model aggregates, daily series, request list); the
 * window start is always derived server-side from `days`.
 */

router.get(paths.usage.summary, (req: Request, res: Response) => {
  const apiKeyId = req.apiKey?.id ?? null;
  if (!apiKeyId) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const surface = readSurface(req, res);
  if (surface === null) return;
  const scope = { ...res.locals.usageProvider, apiKeyId, surface, model: readModel(req), fromMs: fromMsForDays(readDays(req)) };
  res.json({
    summary: summary(scope),
    byModel: byModel(scope),
  });
});

router.get(paths.usage.daily, async (req: Request, res: Response) => {
  const apiKeyId = req.apiKey?.id ?? null;
  if (!apiKeyId) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const surface = readSurface(req, res);
  if (surface === null) return;
  const days = readDays(req);
  const bundle = await usageJob('daily', { ...res.locals.usageProvider, apiKeyId, days, surface, model: readModel(req), fromMs: fromMsForDays(days) });
  res.json({
    days,
    series: bundle.series,
    summary: bundle.summary,
    byModel: bundle.modelTotals,
    byModelDaily: bundle.byModel,
  });
});

// Request-performance series for the shared usage template's
// request-performance section (same contract as /admin/api/stats/perf,
// minus the cross-key `keyId` dimension: the window is always scoped to
// this key). One fetch serves the daily (day, model) summaries (dates/rows)
// and the per-request scatter points.
router.get(paths.usage.perf, async (req: Request, res: Response) => {
  const apiKeyId = req.apiKey?.id ?? null;
  if (!apiKeyId) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const surface = readSurface(req, res);
  if (surface === null) return;
  const days = readDays(req);
  const model = readModel(req);
  const fromMs = fromMsForDays(days);
  const scope = { ...res.locals.usageProvider, days, model, apiKeyId, surface, fromMs };
  if (req.query.view === 'points') return res.json(await usageJob('points', scope));
  res.json({ ...dailyPerf(scope), ...perfPoints(scope) });
});

router.get(paths.usage.models, async (req: Request, res: Response) => {
  const apiKeyId = req.apiKey?.id ?? null;
  if (!apiKeyId) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const surface = readSurface(req, res);
  if (surface === null) return;
  const scope = { apiKeyId, surface, fromMs: fromMsForDays(readDays(req)) };
  const providerModels = await usageJob('models', scope);
  const models = [...new Set(providerModels.map(pair => pair.model))];
  res.json({ models: models.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))), providerModels });
});

router.get(paths.usage.recent, (req: Request, res: Response) => {
  const apiKeyId = req.apiKey?.id ?? null;
  if (!apiKeyId) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const surface = readSurface(req, res);
  if (surface === null) return;
  const days = readDays(req);
  const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '50'), 10) || 50, 1), 200);
  const offset = Math.min(Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0), 1_000_000);
  const page = recent({ ...res.locals.usageProvider, apiKeyId, surface, model: readModel(req), days, limit, offset });
  res.json({ rows: page.rows, total: page.total, limit, offset, days });
});

export default router;
