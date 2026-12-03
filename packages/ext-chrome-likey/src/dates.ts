/** Day grouping for the saved list. All of it works in the viewer's local time. */

export type DayGroup<T> = { key: string; label: string; items: T[] };

const pad = (n: number): string => String(n).padStart(2, '0');

/** `YYYY-MM-DD` of the local day `ms` falls on. */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** `Today`, `Yesterday`, else a weekday and date (with the year when it is not this year). */
export function dayLabel(ms: number, now: number, locale?: string): string {
  const key = dayKey(ms);
  const today = new Date(now);
  if (key === dayKey(now)) return 'Today';
  if (key === dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).getTime())) return 'Yesterday';
  const d = new Date(ms);
  const sameYear = d.getFullYear() === today.getFullYear();
  return d.toLocaleDateString(locale, sameYear ? { weekday: 'short', month: 'short', day: 'numeric' } : { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
}

/** The time of day, in the viewer's format. */
export function timeLabel(ms: number, locale?: string): string {
  return new Date(ms).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

/** Group items (already newest first) under their day. The order is kept: groups and items stay newest first. */
export function groupByDay<T extends { savedAt: number }>(items: T[], now: number, locale?: string): DayGroup<T>[] {
  const groups: DayGroup<T>[] = [];
  for (const item of items) {
    const key = dayKey(item.savedAt);
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.items.push(item);
    else groups.push({ key, label: dayLabel(item.savedAt, now, locale), items: [item] });
  }
  return groups;
}
