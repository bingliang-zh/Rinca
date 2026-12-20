import type { AgentState } from '../harness/api';
export type { AgentState };

export type PaneView = 'devices' | 'kanban' | 'sessions' | 'rich' | 'tui';
export type PaneEdge = 'left' | 'right' | 'top' | 'bottom';

export type PaneLocation = { view: PaneView; session: string | null; runtime?: string | null };
export type PaneNavigation = { past: PaneLocation[]; future: PaneLocation[] };

export interface PaneNode {
  type: 'pane';
  id: string;
  view: PaneView;
  session: string | null;
  runtime?: string | null;
  history?: PaneNavigation;
}

export interface SplitNode {
  type: 'split';
  id: string;
  dir: 'h' | 'v';
  ratio: number;
  a: PaneTree;
  b: PaneTree;
}

export type PaneTree = PaneNode | SplitNode;
export type StoredPaneNode = { type: 'pane'; id: string } & PaneLocation & { history?: PaneNavigation };
export type StoredSplitNode = { type: 'split'; id: string; dir: 'h' | 'v'; ratio: number; a: StoredTree; b: StoredTree };
export type StoredTree = StoredPaneNode | StoredSplitNode;

export interface PaneRect { left: number; top: number; width: number; height: number }
export interface PositionedPane { node: PaneNode; rect: PaneRect }
export interface DividerNode { node: SplitNode; parent: PaneRect; limits: [number, number]; rect: PaneRect }

export interface Device {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  managed: boolean;
  removing?: boolean;
  gatewayUpgradable?: boolean;
}

export interface DeviceLane extends Device {
  sessions: AgentState[];
  loading: boolean;
  error: string;
}
import type { ReactNode } from 'react';

export interface PanePrepare { runtime: string; error?: string }

export interface PaneContext {
  activeId: string | null;
  count: number;
  focus: (id: string) => void;
  setView: (id: string, view: PaneView) => void;
  openSession: (session: string) => void;
  adopt: (paneId: string, session: string, runtime?: string) => void;
  updatePane: (id: string, update: (node: PaneTree) => PaneTree) => void;
  split: (id: string, edge: PaneEdge) => void;
  close: (id: string) => void;
  preview?: boolean;
  preparing?: Record<string, PanePrepare>;
}

export interface DropTarget { id: string; edge: PaneEdge }

export interface PaneComponentProps {
  node: PaneNode;
  ctx: PaneContext;
  rect?: Omit<Partial<PaneRect>, 'height'> & { height?: number | string };
  hidden?: boolean;
  dragProps?: Record<string, unknown>;
  setDropTarget: (value: DropTarget | null | ((old: DropTarget | null) => DropTarget | null)) => void;
  dragSource: { current: string | null };
  move: (source: string, target: string, edge: PaneEdge) => void;
  children?: ReactNode;
}

export interface SessionsContextValue {
  sessions: AgentState[];
  byId: Record<string, AgentState>;
  error: string;
  connected: boolean | null;
  loaded: boolean;
  runtime: string;
  selectRuntime: (value: string) => void;
  startSession: (deviceId: string, paneId: string) => Promise<void>;
  openDeviceSession: (deviceId: string, session: AgentState, paneId: string) => void;
  remove: (id: string, device?: string) => Promise<void>;
  removedSessions?: ReadonlySet<string>;
  updateSession: (id: string, state: AgentState, runtime?: string) => void;
  reload: () => void;
}

export interface DeviceOrderStore {
  ids: string[];
  ready: boolean;
  error: string | null;
  retry: () => void;
  move: (devices: Device[], source: string, target: string, after: boolean) => boolean;
}

export type DeviceOrderMove = number | 'first' | 'last';

export interface DeviceSortStore {
  register: (id: string, element: HTMLElement | null) => void;
  name: (id: string) => string;
  moveByKey: (id: string, move: DeviceOrderMove) => void;
}
