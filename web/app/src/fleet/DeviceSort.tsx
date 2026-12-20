import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { DndContext, closestCorners, PointerSensor, useSensor, useSensors, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useT } from '../i18n/i18n';
import { moveDevice } from './DeviceOrder';
import { FleetConnectionLost } from './FleetStatusOverlay';
import type { Device, DeviceOrderMove, DeviceOrderStore, DeviceSortStore } from './types';

/* Device rows are sortable in one place: DnD Kit owns the pointer gesture,
   which is the part that needs real collision and capture handling, while the
   keyboard path stays a plain list move so Home/End answer in one keypress and
   the row keeps focus. Both commit through the same shared order, and both
   read the result out in the app language because the library's own phrases
   name raw ids. */
const SortContext = createContext<DeviceSortStore | null>(null);

export function useSortableDevice(id: string, disabled = false) {
  const sort = useContext(SortContext), t = useT();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id, disabled });
  const setHandleRef = useCallback((el: HTMLElement | null) => {
    sort?.register(id, el);
    setActivatorNodeRef(el);
  }, [id, setActivatorNodeRef, sort]);
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const keys: Record<string, DeviceOrderMove> = { ArrowUp: -1, ArrowDown: 1, Home: 'first', End: 'last' };
    const move = keys[event.key] as DeviceOrderMove | undefined;

    if (!sort || move === undefined) return;
    event.preventDefault(); event.stopPropagation();
    sort.moveByKey(id, move);
  };
  return {
    rowRef: setNodeRef,
    rowProps: {
      'data-device-id': id,
      style: {
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? .55 : undefined,
        // Keep the live dragged row above unrelated controls (such as Connect).
        position: isDragging ? 'relative' as const : undefined,
        zIndex: isDragging ? 1 : undefined,
      },
    },
    handleRef: setHandleRef,
    handleProps: { 'data-sort-handle': id, 'aria-label': t('fleet.reorder_device', { name: sort?.name(id) ?? id }),
      ...attributes, ...listeners, onKeyDown },
  };
}

export function deviceOrderTarget<T extends Device>(devices: T[], activeId: string, overId?: string, dy = 0) {
  const source = devices.findIndex(device => device.id === activeId);

  const target = devices.findIndex(device => device.id === overId);
  if (source < 0 || target < 0) return null;
  // A tall lane can contain the whole gesture, so a drop back on the source row
  // reads as "move the way I dragged" and lands beside its neighbour.
  if (source === target) {
    const neighbor = devices[source + (dy > 0 ? 1 : -1)];
    return dy && neighbor ? { id: neighbor.id, after: dy > 0 } : null;
  }
  return { id: devices[target].id, after: target > source };
}

export function DeviceSort({ devices, order, children }: { devices: Device[]; order: DeviceOrderStore; children: ReactNode }) {
  const t = useT();
  const connectionLost = useContext(FleetConnectionLost);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const handles = useRef(new Map<string, HTMLElement>());
  const [spoken, setSpoken] = useState('');
  const register = useCallback((id: string, el: HTMLElement | null) => {
    if (el) handles.current.set(id, el); else handles.current.delete(id);
  }, []);
  const name = (id: string): string => devices.find(device => device.id === id)?.name ?? id;
  // The row keeps the keyboard: after the list re-renders, focus follows the
  // device that moved rather than landing on whatever occupies the old slot.
  const commit = (source: string, target: string, after: boolean) => {
    if (connectionLost) return;
    const next = moveDevice(devices, source, target, after);
    if (!next || !order?.move(devices, source, target, after)) return;
    setSpoken(t('fleet.device_order_position', { name: name(source), position: next.indexOf(source) + 1, count: next.length }));
    requestAnimationFrame(() => handles.current.get(source)?.focus({ preventScroll: true }));
  };
  const moveByKey = (id: string, move: DeviceOrderMove) => {
    const index = devices.findIndex(device => device.id === id);
    if (index < 0) return;
    const target = move === 'first' ? 0 : move === 'last' ? devices.length - 1 : index + move;
    if (target < 0 || target >= devices.length || target === index) return;
    commit(id, devices[target].id, target > index);
  };
  const pointer = {
    onDragStart: ({ active }: DragStartEvent) => setSpoken(t('fleet.device_order_picked_up', { name: name(String(active.id)) })),
    onDragEnd: (event: DragEndEvent) => {
      const target = deviceOrderTarget(devices, String(event.active.id), event.over ? String(event.over.id) : undefined, event.delta?.y);
      if (target) commit(String(event.active.id), target.id, target.after);
    },
    onDragCancel: () => setSpoken(t('fleet.device_order_cancelled')),
  };
  // One live region for both paths: the library's own region stays silent.
  const silent = { onDragStart: () => undefined, onDragOver: () => undefined, onDragEnd: () => undefined, onDragCancel: () => undefined };
  return <SortContext.Provider value={{ register, name, moveByKey }}>
    <DndContext sensors={sensors} collisionDetection={closestCorners} onDragStart={pointer.onDragStart}
      onDragEnd={pointer.onDragEnd} onDragCancel={pointer.onDragCancel}
      accessibility={{ announcements: silent, screenReaderInstructions: { draggable: t('fleet.device_order_instructions') } }}>
      <SortableContext items={devices.map(device => device.id)} strategy={verticalListSortingStrategy}>
        {children}
      </SortableContext>
    </DndContext>
    <span className="sr-only" data-sort-status role="status" aria-live="polite" aria-atomic="true">{spoken}</span>
  </SortContext.Provider>;
}
