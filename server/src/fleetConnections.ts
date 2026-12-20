import { notifyFleetNotice } from './fleetBrowserEvents';

export type FleetSessionEvent =
  | { type: 'changed' | 'deleted' }
  | { type: 'ui'; ui: { revision: number; prompt: Record<string, unknown> | null } }
  | { type: 'terminal'; cursor: number; data: string; reset: boolean; stream: string; exited?: boolean; replayComplete?: boolean };
export type FleetSessionStream = { mode: 'chat' | 'terminal'; cursor?: number; terminalStream?: string };

export interface FleetConnection {
  close(): void;
  requestState?(): Promise<unknown>;
  sessionSnapshot?(session: string, before?: string, reference?: string): Promise<unknown>;
  sessionImage?(session: string, image: string, offset: number): Promise<unknown>;
  releaseSession?(session: string, reference: string): Promise<unknown>;
  sessionModels?(session: string): Promise<unknown>;
  setSessionModel?(session: string, provider: string, model: string): Promise<unknown>;
  abortSession?(session: string): Promise<unknown>;
  enableSessionUi?(session: string): Promise<unknown>;
  respondSessionUi?(session: string, dialogId: string, value: string | boolean | null): Promise<unknown>;
  terminalRead?(session: string, cursor: number, wait?: number): Promise<unknown>;
  terminalInput?(session: string, data: string): Promise<unknown>;
  terminalResize?(session: string, cols: number, rows: number): Promise<unknown>;
  subscribeSession?(session: string, stream: FleetSessionStream, onEvent: (event: FleetSessionEvent) => void, onClose: () => void): Promise<() => void>;
  promptSession?(session: string, message: string): Promise<unknown>;
  closeSession?(session: string): Promise<unknown>;
  createSession?(): Promise<unknown>;
  deleteSession?(session: string): Promise<unknown>;
  listSessions?(params: { cursor?: string; limit?: number }): Promise<unknown>;
  kanbanMove?(params: { session: string; column: string; before?: string }): Promise<unknown>;
  kanbanOrder?(params: { column: string; ids: string[] }): Promise<unknown>;
}

/** Tracks one active transport per device, independently of its protocol. */
export class FleetConnections {
  private readonly connections = new Map<string, { owner: string; connection: FleetConnection; revision?: string | null }>();

  attach(device: string, owner: string, connection: FleetConnection): void {
    const previous = this.connections.get(device);
    this.connections.set(device, { owner, connection });
    if (previous && previous.connection !== connection) previous.connection.close();
    this.notify(owner, device);
  }

  get(device: string): FleetConnection | undefined {
    return this.connections.get(device)?.connection;
  }

  /** Latest reported gateway revision for an attached device; undefined until reported. */
  revision(device: string): string | null | undefined {
    return this.connections.get(device)?.revision;
  }

  /** Stores a device's reported gateway revision; no-op for a stale connection. */
  setRevision(device: string, connection: FleetConnection, revision: string | null): boolean {
    const current = this.connections.get(device);
    if (current?.connection !== connection) return false;
    if (current.revision !== revision) {
      current.revision = revision;
      this.notify(current.owner, device);
    }
    return true;
  }

  detach(device: string, connection: FleetConnection): void {
    const current = this.connections.get(device);
    if (current?.connection !== connection) return;
    this.connections.delete(device);
    this.notify(current.owner, device);
  }

  closeDevice(device: string): boolean {
    const current = this.connections.get(device);
    if (!current) return false;
    this.connections.delete(device);
    current.connection.close();
    this.notify(current.owner, device);
    return true;
  }

  private notify(owner: string, device: string): void {
    notifyFleetNotice(owner, { kind: 'devices' });
    notifyFleetNotice(owner, { kind: 'sessions', device });
  }

  closeOwner(owner: string): void {
    for (const device of [...this.connections.keys()]) {
      if (this.connections.get(device)?.owner === owner) this.closeDevice(device);
    }
  }
}

export const fleetConnections = new FleetConnections();
