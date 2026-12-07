// The sender's rule: before using protocol features in an intent for an app,
// read that app's capability records on every transport the intent goes out
// on, and use the features only if
//
//   1. at least one record within ANNOUNCE_WINDOW_MS exists, and
//   2. every record within the window is readable and lists every feature.
//
// Otherwise send today's payload, field for field. No records at all (the
// receivers predate negotiation), a store that can't be read, a record that
// can't be opened, or one device in the window still on an older version: all
// of these fall back.

import { ANNOUNCE_WINDOW_MS } from '../constants/index.js';

import { type DeriveKey, type OpenedCapabilityRecord, openCapabilityRecord } from './record.js';
import type { CapabilityStore } from './store.js';

/** Pure: whether `features` may be used, given the records a sender read. */
export function featuresAvailable(
  records: readonly (OpenedCapabilityRecord | null)[],
  features: readonly string[],
  now: Date = new Date(),
): boolean {
  if (features.length === 0) return true;
  const cutoff = now.getTime() - ANNOUNCE_WINDOW_MS;
  const inWindow = records.filter(
    (r): r is OpenedCapabilityRecord => r !== null && Date.parse(r.written_at) >= cutoff,
  );
  if (inWindow.length === 0) return false;
  return inWindow.every((r) => r.readable && features.every((f) => r.features.includes(f)));
}

/** Reads and opens every record of `app` on `store`. Throws if the store does. */
export async function readCapabilityRecords(
  store: CapabilityStore,
  app: string,
  deriveKey?: DeriveKey,
): Promise<(OpenedCapabilityRecord | null)[]> {
  const blobs = await store.readRecords(app);
  return Promise.all(blobs.map((blob) => openCapabilityRecord(blob, deriveKey)));
}

export interface FeaturesAvailableOnArgs {
  /** The receiving app the intent is for, e.g. SOURCE_APPS.DAYGLANCE. */
  app: string;
  /** The capability store of every transport the intent will be delivered on. */
  stores: readonly CapabilityStore[];
  features: readonly string[];
  /** The intents `deriveKey`, when intents encryption is on. */
  deriveKey?: DeriveKey;
  now?: Date;
}

/**
 * Reads `app`'s records from every store and applies `featuresAvailable` to
 * all of them together. False when there are no stores, or when any store
 * fails to read: a transport the sender can't read gets today's payload.
 */
export async function featuresAvailableOn(args: FeaturesAvailableOnArgs): Promise<boolean> {
  if (args.features.length === 0) return true;
  if (args.stores.length === 0) return false;
  let records: (OpenedCapabilityRecord | null)[];
  try {
    const perStore = await Promise.all(
      args.stores.map((store) => readCapabilityRecords(store, args.app, args.deriveKey)),
    );
    records = perStore.flat();
  } catch {
    return false;
  }
  return featuresAvailable(records, args.features, args.now);
}
