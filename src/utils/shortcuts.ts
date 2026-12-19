import type { ShortcutConfig } from '../types/snaplite';

const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'] as const;

const KEY_ALIASES: Record<string, string> = {
  control: 'Ctrl',
  ctrl: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  meta: 'Meta',
  cmd: 'Meta',
  command: 'Meta',
  win: 'Meta',
  escape: 'Esc',
  esc: 'Esc',
  ' ': 'Space',
  spacebar: 'Space',
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right',
};

const PURE_MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta']);

export function normalizeShortcutString(raw: string): string {
  const tokens = raw
    .split('+')
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return '';

  const mods = new Set<string>();
  let mainKey = '';

  for (const token of tokens) {
    const lower = token.toLowerCase();
    const mapped = KEY_ALIASES[lower];
    if (mapped && (MODIFIER_ORDER as readonly string[]).includes(mapped)) {
      mods.add(mapped);
    } else if (mapped) {
      mainKey = mapped;
    } else if (/^f([1-9]|1[0-2])$/i.test(token)) {
      mainKey = token.toUpperCase();
    } else if (token.length === 1) {
      mainKey = token.toUpperCase();
    } else {
      mainKey = token[0].toUpperCase() + token.slice(1).toLowerCase();
    }
  }

  if (!mainKey) return '';
  const orderedMods = MODIFIER_ORDER.filter((m) => mods.has(m));
  return [...orderedMods, mainKey].join('+');
}

export function formatKeyboardEventToShortcut(e: {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}): string | null {
  if (!e.key || PURE_MODIFIER_KEYS.has(e.key)) {
    return null;
  }
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Meta');

  const lower = e.key.toLowerCase();
  const keyLabel =
    KEY_ALIASES[lower] ??
    (/^f([1-9]|1[0-2])$/i.test(e.key)
      ? e.key.toUpperCase()
      : e.key.length === 1
        ? e.key.toUpperCase()
        : e.key);

  parts.push(keyLabel);
  return normalizeShortcutString(parts.join('+'));
}

export function matchesShortcut(
  e: {
    key: string;
    ctrlKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    metaKey?: boolean;
  },
  shortcut: string
): boolean {
  const target = normalizeShortcutString(shortcut);
  if (!target) return false;
  const pressed = formatKeyboardEventToShortcut(e);
  return pressed === target;
}

export function detectShortcutConflicts(
  config: ShortcutConfig
): Partial<Record<keyof ShortcutConfig, (keyof ShortcutConfig)[]>> {
  const normalizedEntries = (Object.entries(config) as [keyof ShortcutConfig, string][]).map(
    ([k, v]) => [k, normalizeShortcutString(v)] as const
  );

  const conflicts: Partial<Record<keyof ShortcutConfig, (keyof ShortcutConfig)[]>> = {};
  for (const [keyA, valA] of normalizedEntries) {
    if (!valA) continue;
    const dupes = normalizedEntries
      .filter(([keyB, valB]) => keyB !== keyA && valB === valA)
      .map(([keyB]) => keyB);
    if (dupes.length > 0) {
      conflicts[keyA] = dupes;
    }
  }
  return conflicts;
}
