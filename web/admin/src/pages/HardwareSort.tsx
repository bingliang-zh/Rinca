import { useState, type CSSProperties, type ReactNode } from 'react';
import { PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { arrayMove, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import styles from './HardwareMonitor.module.css';

const storageKey = 'admin.hardware.deviceOrder';

function readOrder(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) return ids;
  } catch { /* Storage may be disabled or invalid. */ }
  return [];
}

export function useTargetOrder<T extends { id: string }>(devices: T[]) {
  const [order, setOrder] = useState(readOrder);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const remaining = new Map(devices.map(device => [device.id, device]));
  const targets: T[] = [];
  for (const id of order) {
    const device = remaining.get(id);
    if (device) targets.push(device);
    remaining.delete(id);
  }
  targets.push(...remaining.values());
  const ids = targets.map(target => target.id);
  function move(from: number, to: number) {
    if (from < 0 || to < 0 || to >= ids.length || from === to) return;
    const next = arrayMove(ids, from, to);
    setOrder(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Keep in memory. */ }
  }
  function onDragEnd({ active, over }: DragEndEvent) {
    if (over) move(ids.indexOf(String(active.id)), ids.indexOf(String(over.id)));
  }
  return { targets, ids, move, sensors, onDragEnd };
}

export function SortableTarget({ target, move, children }: {
  target: { id: string; label: string };
  move: (from: number, to: number) => void;
  children: (props: { ref: (node: HTMLElement | null) => void; style: CSSProperties }, grip: ReactNode) => ReactNode;
}) {
  const { setNodeRef, setActivatorNodeRef, attributes, listeners, transform, transition, isDragging, index, items } = useSortable({ id: target.id });
  const style: CSSProperties = { transform: CSS.Transform.toString(transform), transition,
    ...(isDragging && { position: 'relative', zIndex: 1, opacity: 0.7 }) };
  const grip = items.length > 1 && <button type="button" ref={setActivatorNodeRef} className={styles.grip}
    {...attributes} {...listeners} aria-label={`Reorder ${target.label}`} data-tooltip="Drag to reorder or use arrow keys, Home or End"
    onKeyDown={event => {
      const destinations: Record<string, number> = { ArrowUp: index - 1, ArrowLeft: index - 1,
        ArrowDown: index + 1, ArrowRight: index + 1, Home: 0, End: items.length - 1 };
      const to = destinations[event.key];
      if (to === undefined) return;
      event.preventDefault();
      move(index, to);
    }}>
    <svg aria-hidden="true" width="12" height="18" fill="currentColor">
      {[3, 9, 15].map(y => <g key={y}><circle cx="3" cy={y} r="1.6"/><circle cx="9" cy={y} r="1.6"/></g>)}
    </svg>
  </button>;
  return children({ ref: setNodeRef, style }, grip);
}
