/** Review-queue keyboard shortcuts. The map is data so the help box and the handler cannot disagree. */
export type ReviewCommand = 'approve' | 'reject' | 'edit' | 'place' | 'merge' | 'next' | 'previous' | 'open' | 'help';

export const SHORTCUTS: { key: string; command: ReviewCommand; label: string }[] = [
  { key: 'a', command: 'approve', label: 'Approve and publish' },
  { key: 'r', command: 'reject', label: 'Reject' },
  { key: 'e', command: 'edit', label: 'Edit title, category, summaries' },
  { key: 'p', command: 'place', label: 'Change place' },
  { key: 'm', command: 'merge', label: 'Merge into a duplicate' },
  { key: 'j', command: 'next', label: 'Next item' },
  { key: 'k', command: 'previous', label: 'Previous item' },
  { key: 'o', command: 'open', label: 'Open the original in a new tab' },
  { key: '?', command: 'help', label: 'Show or hide this list' },
];

export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  /** The element that has focus. */
  target?: { tagName?: string; isContentEditable?: boolean } | null;
}

/** Which command a key press means; none while typing in a field, with a modifier held, or with a dialog open. */
export function commandFor(event: KeyLike, dialogOpen = false): ReviewCommand | undefined {
  if (dialogOpen || event.ctrlKey || event.metaKey || event.altKey) return undefined;
  const tag = event.target?.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return undefined;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (key === 'ArrowDown' || key === 'ArrowRight') return 'next';
  if (key === 'ArrowUp' || key === 'ArrowLeft') return 'previous';
  return SHORTCUTS.find((s) => s.key === key)?.command;
}
