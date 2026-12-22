/**
 * Button layout for the Repo Identity card: the order of parent icons and actions, and the suggested
 * groups (`git`, `apps`, `docs`). Pure. `pf actions move` and `pf actions suggest` apply what this returns.
 */

/** One action the layout can place. `menu` is the parent it already belongs to. */
export interface SlotAction {
  id: string;
  /** Tooltip, also what the frontend / backend / docs matchers compare. */
  label: string;
  menu?: string;
  featured: boolean;
}

/** The parts of a parent the layout reads. */
export interface SlotMenu {
  items?: readonly string[];
  promoteSingle?: boolean;
}

/** A group `pf actions suggest` can write. */
export interface Suggestion {
  /** Menu id it creates (`git`, `apps`, `docs`). */
  id: string;
  label: string;
  icon: string;
  /** Draw the one visible child as that action. */
  promoteSingle: boolean;
  /** Member action ids, in the order they are listed. */
  actions: string[];
  summary: string;
}

/** What a move or an apply writes. `items` is the menus whose child order changed. */
export interface LayoutWrite {
  buttonOrder: string[];
  items: Record<string, string[]>;
  /** Something would be written (the order, even when the row was already at the end). */
  changed: boolean;
  /** The row actually changed places. Absent on writes that are not a move. */
  placed?: boolean;
}

const FRONT = /^(front-?end)$/i;
const BACK = /^(back-?end)$/i;
const DOCS = /^(docs?)$/i;
const SHOWCASE = /^(showcase|ui-showcase|storybook|gallery)$/i;

/** Menu ids the repo defined plus any `menu` an action already names. */
export function menuIds(actions: readonly SlotAction[], menus: Readonly<Record<string, SlotMenu>>): Set<string> {
  const ids = new Set(Object.keys(menus));
  for (const action of actions) {
    if (action.menu) ids.add(action.menu);
  }
  return ids;
}

/**
 * A top-level slot is a menu id or an action id. An action outside any menu whose id is also a menu's
 * (`ui` beside the parent `ui`) would be the same slot, so it is written `action:ui`.
 */
export const ACTION_SLOT = 'action:';

/** The top-level slot of an action that is not in a menu. */
export function actionSlot(id: string, menus: ReadonlySet<string>): string {
  return menus.has(id) ? `${ACTION_SLOT}${id}` : id;
}

/** The action a slot stands for, when the slot is not a menu. */
function slotAction<T extends { id: string; menu?: string }>(slot: string, byId: ReadonlyMap<string, T>, menus: ReadonlySet<string>): T | undefined {
  if (menus.has(slot)) return undefined;
  const direct = byId.get(slot);
  if (direct) return direct;
  if (!slot.startsWith(ACTION_SLOT)) return undefined;
  const id = slot.slice(ACTION_SLOT.length);
  return menus.has(id) ? byId.get(id) : undefined;
}

/**
 * Members of one menu: `items` first (only ids that really belong), then members the list left out,
 * in the order `actions` has them.
 */
export function childIds(actions: readonly SlotAction[], menuId: string, items: readonly string[] | undefined): string[] {
  const members = actions.filter((action) => action.menu === menuId);
  const memberIds = new Set(members.map((action) => action.id));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of items ?? []) {
    if (memberIds.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const action of members) {
    if (!seen.has(action.id)) {
      seen.add(action.id);
      out.push(action.id);
    }
  }
  return out;
}

/**
 * The top-level slots implied by the action list: a menu id where its first child sits, an action id
 * otherwise, then menus that have no children.
 */
export function materializeOrder(actions: readonly SlotAction[], menus: Readonly<Record<string, SlotMenu>>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const knownMenus = menuIds(actions, menus);
  for (const action of actions) {
    const slot = action.menu ?? actionSlot(action.id, knownMenus);
    if (seen.has(slot)) continue;
    seen.add(slot);
    out.push(slot);
  }
  for (const id of Object.keys(menus)) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * The order the card and the settings page share. A stored `buttonOrder` leads; ids it does not mention
 * follow, in pf's order (actions with no menu, then menus). Absent: `materializeOrder`.
 */
export function displayOrder(
  actions: readonly SlotAction[],
  menus: Readonly<Record<string, SlotMenu>>,
  buttonOrder: readonly string[] | undefined,
): string[] {
  if (!buttonOrder?.length) return materializeOrder(actions, menus);
  const knownMenus = menuIds(actions, menus);
  const known = new Set(actions.map((action) => action.id));
  for (const action of actions) {
    if (!action.menu) known.add(actionSlot(action.id, knownMenus));
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of buttonOrder) {
    if (seen.has(id) || (!knownMenus.has(id) && !known.has(id))) continue;
    seen.add(id);
    out.push(id);
  }
  for (const action of actions) {
    if (action.menu) continue;
    const slot = actionSlot(action.id, knownMenus);
    if (seen.has(slot)) continue;
    seen.add(slot);
    out.push(slot);
  }
  for (const id of knownMenus) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Actions in card order. A menu id in `buttonOrder` becomes its children (`items`, then the rest).
 * An action that belongs to a menu is not also a top-level slot. Absent order: the list unchanged.
 */
export function expandActions<T extends { id: string; menu?: string }>(
  actions: readonly T[],
  menus: Readonly<Record<string, SlotMenu | undefined>>,
  buttonOrder: readonly string[] | undefined,
): T[] {
  if (!buttonOrder?.length) return [...actions];
  const slots: SlotAction[] = actions.map((action) => ({ id: action.id, label: action.id, menu: action.menu, featured: false }));
  const knownMenus = menuIds(slots, menus as Record<string, SlotMenu>);
  const byId = new Map(actions.map((action) => [action.id, action]));
  const consumed = new Set<string>();
  const out: T[] = [];
  const takeChildren = (menuId: string) => {
    for (const id of childIds(slots, menuId, menus[menuId]?.items)) {
      const action = byId.get(id);
      if (!action || consumed.has(id)) continue;
      consumed.add(id);
      out.push(action);
    }
  };
  for (const slot of buttonOrder) {
    if (knownMenus.has(slot)) {
      takeChildren(slot);
      continue;
    }
    const action = slotAction(slot, byId, knownMenus);
    if (!action || consumed.has(action.id) || action.menu) continue;
    consumed.add(action.id);
    out.push(action);
  }
  for (const action of actions) {
    if (consumed.has(action.id)) continue;
    consumed.add(action.id);
    out.push(action);
  }
  return out;
}

function sameList(stored: readonly string[] | undefined, next: readonly string[]): boolean {
  return !!stored && stored.length === next.length && stored.every((id, i) => id === next[i]);
}

/**
 * Swap `id` with the previous or next displayed slot. Slots in `displayed` keep their places in `order`;
 * the ones between them stay put.
 */
function swapDisplayed(order: readonly string[], displayed: readonly string[], id: string, dir: 'up' | 'down'): { order: string[]; changed: boolean } {
  const shown = new Set(displayed);
  const index = displayed.indexOf(id);
  const neighbor = dir === 'up' ? index - 1 : index + 1;
  if (index < 0 || neighbor < 0 || neighbor >= displayed.length) return { order: [...order], changed: false };
  const next = displayed.slice();
  const current = next[index]!;
  next[index] = next[neighbor]!;
  next[neighbor] = current;
  let cursor = 0;
  return { order: order.map((slot) => (shown.has(slot) ? next[cursor++]! : slot)), changed: true };
}

/** Top-level slots the settings page shows: every menu, and every featured action that is not in one. The moving id counts too. */
function topDisplayed(actions: readonly SlotAction[], order: readonly string[], menus: ReadonlySet<string>, moving: string): string[] {
  const featured = new Set(actions.filter((action) => action.featured && !action.menu).map((action) => actionSlot(action.id, menus)));
  return order.filter((slot) => menus.has(slot) || featured.has(slot) || slot === moving);
}

/**
 * Move a parent, or an action, up or down. The first move writes `buttonOrder` from the current list.
 * An action that sits in a menu moves among that menu's children; anything else moves among the top-level slots.
 */
export function planMove(
  actions: readonly SlotAction[],
  menus: Readonly<Record<string, SlotMenu>>,
  buttonOrder: readonly string[] | undefined,
  id: string,
  dir: 'up' | 'down',
): ({ ok: true } & LayoutWrite) | { ok: false; error: string } {
  const knownMenus = menuIds(actions, menus);
  const order = displayOrder(actions, menus, buttonOrder);
  const byId = new Map(actions.map((item) => [item.id, item]));
  const own = id.startsWith(ACTION_SLOT) ? slotAction(id, byId, knownMenus) : undefined;
  if (own && !own.menu) {
    const swapped = swapDisplayed(order, topDisplayed(actions, order, knownMenus, id), id, dir);
    return { ok: true, buttonOrder: swapped.order, items: {}, changed: swapped.changed || !sameList(buttonOrder, swapped.order), placed: swapped.changed };
  }
  const action = byId.get(id);
  if (action?.menu) {
    const menuId = action.menu;
    const children = childIds(actions, menuId, menus[menuId]?.items);
    const swapped = swapDisplayed(children, children, id, dir);
    const items = swapped.changed ? { [menuId]: swapped.order } : {};
    // The first move records the current top-level order, even when this child was already at the end.
    const changed = swapped.changed || !buttonOrder?.length;
    return { ok: true, buttonOrder: order, items, changed, placed: swapped.changed };
  }
  // A menu id moves the parent. An action that is not in a menu moves itself. When a menu and an action
  // share an id, the parent is the row that moves.
  if (!action && !knownMenus.has(id)) return { ok: false, error: `no such action or menu: ${id}.` };
  const slot = knownMenus.has(id) ? id : action!.id;
  const swapped = swapDisplayed(order, topDisplayed(actions, order, knownMenus, slot), slot, dir);
  return {
    ok: true,
    buttonOrder: swapped.order,
    items: {},
    changed: swapped.changed || !sameList(buttonOrder, swapped.order),
    placed: swapped.changed,
  };
}

/**
 * Put an action in a menu, or take it out (`menu` `''`). Out: the action becomes a top-level slot where
 * the parent was. In: it is appended to that parent's children, and a parent that was not placed yet
 * takes the action's slot.
 */
export function planAssignMenu(
  actions: readonly SlotAction[],
  menus: Readonly<Record<string, SlotMenu>>,
  buttonOrder: readonly string[] | undefined,
  id: string,
  menu: string,
): ({ ok: true; menu: string } & LayoutWrite) | { ok: false; error: string } {
  const action = actions.find((item) => item.id === id);
  if (!action) return { ok: false, error: `no such action: ${id}.` };
  const current = action.menu ?? '';
  if (current === menu) return { ok: true, menu, buttonOrder: displayOrder(actions, menus, buttonOrder), items: {}, changed: false };
  const order = displayOrder(actions, menus, buttonOrder);
  const items: Record<string, string[]> = {};
  const knownMenus = menuIds(actions, menus);
  if (menu === '') {
    if (current) items[current] = childIds(actions, current, menus[current]?.items).filter((child) => child !== id);
    // The parent it leaves stays, so an action named like it needs the `action:` slot.
    const own = actionSlot(id, new Set([...knownMenus, current]));
    const at = order.indexOf(current);
    const next = order.filter((slot) => slot !== own);
    next.splice(at >= 0 ? at : next.length, 0, own);
    return { ok: true, menu: '', buttonOrder: next, items, changed: true };
  }
  if (current) items[current] = childIds(actions, current, menus[current]?.items).filter((child) => child !== id);
  items[menu] = [...childIds(actions, menu, menus[menu]?.items).filter((child) => child !== id), id];
  // An action in a menu has no top-level slot of its own; `id` there may be a parent's slot.
  const own = current ? undefined : actionSlot(id, knownMenus);
  const at = own ? order.indexOf(own) : -1;
  const next = order.filter((slot) => slot !== own);
  if (!next.includes(menu)) {
    const parentAt = current ? next.indexOf(current) : -1;
    const insert = at >= 0 ? at : parentAt >= 0 ? parentAt : next.length;
    next.splice(insert, 0, menu);
  }
  return { ok: true, menu, buttonOrder: next, items, changed: true };
}

/** Where `planPlace` puts something. */
export interface Place {
  /** Absent: `id` is a top-level slot (a parent, or `action:x`). `''`: the action goes to the top level. A name: into that menu. */
  menu?: string;
  /** The sibling it lands before: a top-level slot, or an action of the menu. Absent: last. */
  before?: string;
}

/** `list` with `item` moved before `before`, or last. */
function insertBefore(list: readonly string[], item: string, before: string | undefined): string[] {
  const next = list.filter((entry) => entry !== item);
  const at = before === undefined ? -1 : next.indexOf(before);
  next.splice(at >= 0 ? at : next.length, 0, item);
  return next;
}

/** Put a parent or an action at an exact place (a drag and drop). A parent an action leaves stays, even when empty. */
export function planPlace(
  actions: readonly SlotAction[],
  menus: Readonly<Record<string, SlotMenu>>,
  buttonOrder: readonly string[] | undefined,
  id: string,
  place: Place,
): ({ ok: true; menu?: string } & LayoutWrite) | { ok: false; error: string } {
  const knownMenus = menuIds(actions, menus);
  const order = displayOrder(actions, menus, buttonOrder);
  const { menu, before } = place;
  const done = (next: string[], items: Record<string, string[]>, moved: boolean, assigned?: string) => {
    const placed = moved || !sameList(order, next);
    return { ok: true as const, ...(assigned !== undefined ? { menu: assigned } : {}), buttonOrder: next, items, changed: moved || !sameList(buttonOrder, next), placed };
  };

  if (menu === undefined) {
    if (!order.includes(id)) return { ok: false, error: `${id} is not a parent or a top-level action.` };
    if (before !== undefined && !order.includes(before)) return { ok: false, error: `${before} is not a parent or a top-level action.` };
    return done(before === id ? order : insertBefore(order, id, before), {}, false);
  }

  const action = actions.find((item) => item.id === id);
  if (!action) return { ok: false, error: `no such action: ${id}.` };
  const current = action.menu ?? '';
  const changes = current !== menu;
  const items: Record<string, string[]> = {};
  const children = (menuId: string) => childIds(actions, menuId, menus[menuId]?.items);
  if (current && changes) items[current] = children(current).filter((child) => child !== id);

  if (menu === '') {
    const own = actionSlot(id, new Set([...knownMenus, ...(current ? [current] : [])]));
    if (before !== undefined && before !== own && !order.includes(before)) return { ok: false, error: `${before} is not a parent or a top-level action.` };
    const next = before === own && order.includes(own) ? order.slice() : insertBefore(order, own, before);
    return done(next, items, changes, changes ? '' : undefined);
  }

  const siblings = children(menu);
  if (before !== undefined && !siblings.includes(before)) return { ok: false, error: `${before} is not in menu ${menu}.` };
  const reordered = before === id ? siblings : insertBefore(siblings, id, before);
  const childMoved = !sameList(siblings, reordered);
  if (childMoved) items[menu] = reordered;
  let next = order;
  if (changes) {
    const own = current ? undefined : actionSlot(id, knownMenus);
    const at = own ? order.indexOf(own) : -1;
    next = order.filter((slot) => slot !== own);
    if (!next.includes(menu)) {
      const parentAt = current ? next.indexOf(current) : -1;
      next.splice(at >= 0 ? at : parentAt >= 0 ? parentAt : next.length, 0, menu);
    }
  }
  return done(next, items, changes || childMoved, changes ? menu : undefined);
}

/** Drop a parent and leave its actions as their own buttons, in their menu order, where the parent was. */
export function planRelease(
  actions: readonly SlotAction[],
  menus: Readonly<Record<string, SlotMenu>>,
  buttonOrder: readonly string[] | undefined,
  menuId: string,
): ({ ok: true; buttonOrder: string[]; clear: string[] } ) | { ok: false; error: string } {
  const known = menuIds(actions, menus);
  if (!known.has(menuId)) return { ok: false, error: `no such menu: ${menuId}.` };
  const children = childIds(actions, menuId, menus[menuId]?.items);
  const order = displayOrder(actions, menus, buttonOrder);
  const at = order.indexOf(menuId);
  const next = order.filter((slot) => slot !== menuId && !children.includes(slot));
  next.splice(at >= 0 ? Math.min(at, next.length) : next.length, 0, ...children);
  // With the parent gone, an action of the same name no longer needs the `action:` slot.
  return { ok: true, buttonOrder: next.map((slot) => (slot === `${ACTION_SLOT}${menuId}` ? menuId : slot)), clear: children };
}

function named(actions: readonly SlotAction[], pattern: RegExp): SlotAction[] {
  return actions.filter((action) => pattern.test(action.id) || pattern.test(action.label));
}

function group(actions: readonly SlotAction[], members: readonly SlotAction[]): SlotAction[] {
  const ids = new Set(members.map((action) => action.id));
  return actions.filter((action) => ids.has(action.id));
}

/**
 * Groups worth offering. A group is skipped when any member already sits in a menu, and when it would
 * hold fewer than two actions. Git is commit and push. Apps is a frontend action and a backend action
 * (the id or the label, as a whole name). Docs is a docs action and a UI showcase action.
 */
export function suggestions(actions: readonly SlotAction[]): Suggestion[] {
  const out: Suggestion[] = [];
  const commit = actions.find((action) => action.id === 'repo:commit');
  const push = actions.find((action) => action.id === 'git:push');
  if (commit && push && !commit.menu && !push.menu) {
    out.push({
      id: 'git',
      label: 'Git',
      icon: 'source-control',
      promoteSingle: true,
      actions: group(actions, [commit, push]).map((action) => action.id),
      summary: 'Group commit and push. When only one of them can be shown, that action is the button.',
    });
  }
  const apps = group(actions, [...named(actions, FRONT), ...named(actions, BACK)]);
  const fronts = named(actions, FRONT);
  const backs = named(actions, BACK);
  if (fronts.length && backs.length && apps.length >= 2 && apps.every((action) => !action.menu)) {
    out.push({
      id: 'apps',
      label: 'Apps',
      icon: 'layers',
      promoteSingle: false,
      actions: apps.map((action) => action.id),
      summary: 'Group the frontend and backend actions.',
    });
  }
  const docs = group(actions, [...named(actions, DOCS), ...named(actions, SHOWCASE)]);
  if (named(actions, DOCS).length && named(actions, SHOWCASE).length && docs.length >= 2 && docs.every((action) => !action.menu)) {
    out.push({
      id: 'docs',
      label: 'Docs',
      icon: 'book',
      promoteSingle: false,
      actions: docs.map((action) => action.id),
      summary: 'Group the docs site and the UI showcase.',
    });
  }
  return out;
}

/** Where a new parent sits: the earliest member's slot (or that member's current parent). An empty parent of the same id moves there. */
function placeGroup(order: readonly string[], menuId: string, members: readonly string[], actions: readonly SlotAction[]): string[] {
  const memberSet = new Set(members);
  const parents = new Set(actions.filter((action) => memberSet.has(action.id) && action.menu).map((action) => action.menu!));
  let earliest = -1;
  const next: string[] = [];
  for (const slot of order) {
    if (slot === menuId) continue;
    if (memberSet.has(slot.startsWith(ACTION_SLOT) ? slot.slice(ACTION_SLOT.length) : slot)) {
      if (earliest < 0) earliest = next.length;
      continue;
    }
    if (earliest < 0 && parents.has(slot)) earliest = next.length;
    next.push(slot);
  }
  next.splice(earliest < 0 ? next.length : earliest, 0, menuId);
  return next;
}

/**
 * Apply the named suggestions. Each one still has to be a current suggestion (a member that already has
 * a menu makes the whole group unavailable). The parent is inserted where the earliest member sits.
 */
export function planApply(
  actions: readonly SlotAction[],
  menus: Readonly<Record<string, SlotMenu>>,
  buttonOrder: readonly string[] | undefined,
  ids: readonly string[],
): ({ ok: true; suggestions: Suggestion[]; buttonOrder: string[] }) | { ok: false; error: string } {
  if (!ids.length) return { ok: false, error: 'name the group: pf actions suggest apply <id>.' };
  const available = suggestions(actions);
  const chosen: Suggestion[] = [];
  for (const id of ids) {
    const suggestion = available.find((item) => item.id === id);
    if (!suggestion) return { ok: false, error: `no suggestion "${id}".` };
    chosen.push(suggestion);
  }
  let order = displayOrder(actions, menus, buttonOrder);
  for (const suggestion of chosen) order = placeGroup(order, suggestion.id, suggestion.actions, actions);
  return { ok: true, suggestions: chosen, buttonOrder: order };
}
