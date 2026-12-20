import { DEVICES, SESSIONS, byId, COLUMN, TITLES } from '../data.js';

export const COLS = Object.keys(TITLES);
export function normalizeBoard(raw) {
  const seenDevices = new Set(), seenCards = new Set();
  const devices = [];
  for (const device of Array.isArray(raw?.devices) ? raw.devices : []) {
    if (!DEVICES.includes(device?.id) || seenDevices.has(device.id)) continue;
    seenDevices.add(device.id);
    devices.push({ id: device.id, collapsed: !!device.collapsed });
  }
  for (const id of DEVICES) if (!seenDevices.has(id)) devices.push({ id, collapsed: false });
  const cards = Object.fromEntries(COLS.map(col => [col, []]));
  for (const col of COLS) {
    for (const id of Array.isArray(raw?.cards?.[col]) ? raw.cards[col] : []) {
      if (!Object.hasOwn(byId, id) || seenCards.has(id)) continue;
      seenCards.add(id); cards[col].push(id);
    }
  }
  for (const session of SESSIONS) if (!seenCards.has(session.id)) cards[COLUMN[session.status]].push(session.id);
  return { devices, cards };
}
export function moveCard(layout, id, device, column, before) {
  if (byId[id]?.device !== device || !COLS.includes(column) || id === before) return layout;
  const cards = Object.fromEntries(COLS.map(col => [col, layout.cards[col].filter(card => card !== id)]));
  const index = cards[column].indexOf(before);
  cards[column].splice(index < 0 ? cards[column].length : index, 0, id);
  return { ...layout, cards };
}
