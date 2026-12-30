import type { DetectorLabel } from '@pulpfixer/kit/text-detector';

/**
 * stella's entity labels (its capability manifest, `entities`) mapped onto pf's closed set. A label that stella
 * adds later and this table does not know becomes `other`, which `scrub` hides by default: never kept, never lost.
 */
export const STELLA_LABELS: Readonly<Record<string, DetectorLabel>> = Object.freeze({
  person: 'person',
  organization: 'organization',
  'phone number': 'phone',
  address: 'address',
  country: 'place',
  'email address': 'email',
  date: 'date',
  'date of birth': 'date',
  'bank account number': 'account',
  iban: 'iban',
  'tax identification number': 'id',
  'identity card number': 'id',
  'birth number': 'id',
  'national identification number': 'id',
  'social security number': 'id',
  'registration number': 'id',
  'case number': 'id',
  'credit card number': 'card',
  'passport number': 'id',
  crypto: 'account',
  'monetary amount': 'other',
  'land parcel': 'id',
  misc: 'other',
  'ip address': 'ip',
  'mac address': 'id',
  url: 'url',
});

export const mapLabel = (stella: unknown): DetectorLabel => (typeof stella === 'string' && Object.hasOwn(STELLA_LABELS, stella) ? STELLA_LABELS[stella]! : 'other');
