import { paths } from './paths';
import { Router, Request, Response } from 'express';
import { commitWorkspaceTransaction } from './workspaceTransactions';
import { listFleetWorkspaces, createFleetWorkspace, renameFleetWorkspace, deleteFleetWorkspace, reorderFleetWorkspace, getFleetLayout, getFleetWorkspace } from './fleetWorkspaces';
import { getFleetDeviceOrder, putFleetDeviceOrder } from './fleetDeviceOrder';
import { notifyFleetNotice, watchFleetNotice, type FleetNotice } from './fleetBrowserEvents';

export const workspaceRouter = Router();
function stream(owner: string, topic: FleetNotice, res: Response) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const publish = () => { if (!res.destroyed && !res.writableEnded) res.write('data: {}\n\n'); };
  const stop = watchFleetNotice(owner, topic, publish);
  publish();
  const keepalive = setInterval(() => { if (!res.destroyed) res.write(': keep-alive\n\n'); }, 10_000);
  keepalive.unref();
  res.on('close', () => { clearInterval(keepalive); stop(); });
}
function fleetHandler(action: (owner: string, req: Request, res: Response) => unknown) {
  return (req: Request, res: Response) => {
    const owner = req.apiKey?.id;
    if (!owner) { res.status(401).json({ error: 'Unauthorized' }); return; }
    try { const value = action(owner, req, res); if (!res.headersSent) res.json(value); }
    catch (error) { const status = (error as { statusCode?: number }).statusCode ?? 500; res.status(status).json({ error: error instanceof Error ? error.message : 'Workspace request failed' }); }
  };
}
workspaceRouter.get(paths.fleet.workspaces, fleetHandler(owner => listFleetWorkspaces(owner)));
workspaceRouter.get(paths.fleet.workspacesEvents, fleetHandler((owner, _req, res) => stream(owner, { kind: 'workspaces' }, res)));
workspaceRouter.post(paths.fleet.workspaces, fleetHandler((owner, req) => {
  const copyFrom = req.body?.copyFrom;
  if (copyFrom !== undefined && typeof copyFrom !== 'string') throw Object.assign(new Error('Invalid source'), { statusCode: 400 });
  const result = createFleetWorkspace(owner, copyFrom); notifyFleetNotice(owner, { kind: 'workspaces' }); return result;
}));
workspaceRouter.patch(paths.fleet.workspacesById, fleetHandler((owner, req) => {
  const result = renameFleetWorkspace(owner, String(req.params.id), req.body?.name); notifyFleetNotice(owner, { kind: 'workspaces' }); return result;
}));
workspaceRouter.post(paths.fleet.workspacesByIdReorder, fleetHandler((owner, req) => {
  const result = reorderFleetWorkspace(owner, String(req.params.id), req.body); notifyFleetNotice(owner, { kind: 'workspaces' }); return result;
}));
workspaceRouter.delete(paths.fleet.workspacesById, fleetHandler((owner, req) => {
  const id = String(req.params.id), result = deleteFleetWorkspace(owner, id);
  notifyFleetNotice(owner, { kind: 'layout', workspace: id }); notifyFleetNotice(owner, { kind: 'workspaces' }); return result;
}));
workspaceRouter.get(paths.fleet.workspacesByIdPaneTree, fleetHandler((owner, req, res) => {
  res.setHeader('Cache-Control', 'no-store'); return getFleetLayout(owner, String(req.params.id));
}));
workspaceRouter.get(paths.fleet.workspacesByIdPaneTreeEvents, fleetHandler((owner, req, res) => {
  const id = String(req.params.id); getFleetWorkspace(owner, id); stream(owner, { kind: 'layout', workspace: id }, res);
}));
workspaceRouter.post(paths.fleet.workspacesByIdPaneTreeTransactions, fleetHandler((owner, req) => {
  const id = String(req.params.id); getFleetWorkspace(owner, id);
  const result = commitWorkspaceTransaction(owner, req.body, id);
  if (result.committed) notifyFleetNotice(owner, { kind: 'layout', workspace: id }); return result;
}));

/** GET /api/fleet/devices-order — the key's document, or null when unset. */
workspaceRouter.get(paths.fleet.devicesOrder, (req: Request, res: Response) => {
  const id = req.apiKey?.id ?? null;
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.json(getFleetDeviceOrder(id));
});

/** PUT /api/fleet/devices-order — replace the key's document. */
workspaceRouter.put(paths.fleet.devicesOrder, (req: Request, res: Response) => {
  const id = req.apiKey?.id ?? null;
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    res.status(400).json({ error: 'Body must be a JSON object.' });
    return;
  }
  try {
    putFleetDeviceOrder(id, req.body);
  } catch (error) {
    const status = typeof (error as { statusCode?: number })?.statusCode === 'number'
      ? (error as { statusCode: number }).statusCode : 500;
    res.status(status).json({ error: error instanceof Error ? error.message : 'Workspace save failed' });
    return;
  }
  res.json({ updated: true });
});
