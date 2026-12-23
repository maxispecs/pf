import type { ExtraValue, PageInfo } from '../../types.ts';
import type { PageView } from '../view.ts';

/** What a preset adds on top of the generic extraction. */
export type PresetResult = {
  title?: string;
  /** Fields that replace the generic ones (a preset knows its page better than the metadata does). */
  page?: Partial<PageInfo>;
  /** Extra facts, short and flat: shown as chips on the saved page. */
  extra?: Record<string, ExtraValue>;
};

/**
 * A preset recognizes one kind of page (or one site) by its structure and reads more from it.
 *
 * To add one: a file next to this one exporting a `Preset`, and a line in `index.ts`. Presets ship inside the
 * extension (a new extension version adds them); nothing is fetched at run time. They read only through
 * `PageView`, so they can be tested with a few fields and never see form values.
 */
export interface Preset {
  /** Stable id stored on each item it recognized (`item.preset`). */
  id: string;
  /** Shown in the docs and the saved page. */
  label: string;
  /** Cheap structural check; must not throw (a throw counts as no match). */
  matches(view: PageView): boolean;
  extract(view: PageView): PresetResult;
}
