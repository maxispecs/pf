import { articlePreset } from './article.ts';
import { productPreset } from './product.ts';
import type { Preset } from './types.ts';

/**
 * Every preset this version of Likey ships, tried in this order: the first one that matches a page wins.
 * Put a site-specific preset before the structural ones so it takes the page first.
 */
export const PRESETS: readonly Preset[] = [productPreset, articlePreset];

export type { Preset, PresetResult } from './types.ts';
