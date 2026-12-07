// The receive side's single entry point. Every app that consumes intents calls
// `beginReceive` at the start of each transport's poll, before it processes
// anything. It keeps this device's capability record on that transport fresh,
// then hands back the parser the poll uses for envelopes.
//
// Announcing is built in so no app can forget it, and the record always
// carries the package's own ACCEPTED_FEATURES: an app announces exactly what
// its installed package version's schemas accept. Because the record is written
// before the poll reads anything, a device is never the only reader of a
// transport where a newer feature is in use without having announced.

import { ACCEPTED_FEATURES, ANNOUNCE_REFRESH_MS } from '../constants/index.js';
import { MalformedEnvelopeError, NoKeyError } from '../crypto/errors.js';
import type { Envelope } from '../schemas/v1/index.js';
import { parseEncryptedEnvelope } from '../webdav/encrypted-envelope.js';
import { parseEnvelope } from '../webdav/envelope.js';

import { CAPABILITY_RECORD_VERSION, type DeriveKey, sealCapabilityRecord } from './record.js';
import type { CapabilityStore } from './store.js';

/**
 * App-supplied persistent key-value storage. `localStorage` fits as is; so
 * does any async store with the same two methods.
 */
export interface CapabilityDeviceStorage {
  getItem(key: string): string | null | undefined | Promise<string | null | undefined>;
  setItem(key: string, value: string): void | Promise<void>;
}

export interface BeginReceiveArgs {
  /** This (receiving) app's id, e.g. SOURCE_APPS.DAYGLANCE. */
  app: string;
  /**
   * A stable name for the transport being polled, e.g. 'webdav', 'folder',
   * 'icloud', 'vault'. Keys when this device last announced on it.
   */
  transport: string;
  /**
   * The transport's capability store, or null where it has none yet (e.g.
   * GLANCEvault before its capabilities endpoint). Without a store nothing is
   * announced there, and senders on that transport keep today's payload.
   */
  store: CapabilityStore | null;
  storage: CapabilityDeviceStorage;
  /** The intents `deriveKey`, when intents encryption is on. */
  deriveKey?: DeriveKey;
  now?: Date;
}

export type AnnounceResult =
  | { status: 'written' }
  | { status: 'fresh' }
  | { status: 'no-store' }
  | { status: 'failed'; error: unknown };

export interface Receiver {
  /** This device's capability id (not the sync device id). */
  deviceId: string;
  /**
   * What happened to this device's record. A failed write doesn't stop the
   * poll: this device accepts everything it would have announced, so reading
   * is safe; senders only see fewer records and stay conservative. It is
   * retried on the next poll.
   */
  announce: AnnounceResult;
  /**
   * Parses one raw envelope, plaintext or encrypted (routed by its
   * `encrypted` flag). Throws MalformedEnvelopeError for an envelope that
   * fails validation, NoKeyError for an encrypted one without a `deriveKey`,
   * WrongKeyError when decryption fails.
   */
  parse(raw: unknown): Promise<Envelope>;
}

const DEVICE_ID_KEY = 'glance-intents.capabilities.device-id';
const stampKey = (app: string, transport: string): string =>
  `glance-intents.capabilities.announced.${app}.${transport}`;

interface Stamp {
  written_at: string;
  features: string[];
  sealed: boolean;
}

// Concurrent first calls against the same storage must agree on one id.
const deviceIdLoads = new WeakMap<CapabilityDeviceStorage, Promise<string>>();

/** This device's capability id, generated once and kept in `storage`. */
export function capabilityDeviceId(storage: CapabilityDeviceStorage): Promise<string> {
  let load = deviceIdLoads.get(storage);
  if (!load) {
    load = (async () => {
      const existing = await storage.getItem(DEVICE_ID_KEY);
      if (existing) return existing;
      const id = globalThis.crypto.randomUUID();
      await storage.setItem(DEVICE_ID_KEY, id);
      return id;
    })();
    deviceIdLoads.set(storage, load);
    load.catch(() => deviceIdLoads.delete(storage));
  }
  return load;
}

function sameFeatures(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
}

async function needsWrite(
  storage: CapabilityDeviceStorage,
  key: string,
  sealed: boolean,
  now: Date,
): Promise<boolean> {
  const raw = await storage.getItem(key);
  if (!raw) return true;
  let stamp: Stamp;
  try {
    stamp = JSON.parse(raw) as Stamp;
  } catch {
    return true;
  }
  const at = Date.parse(stamp.written_at);
  if (Number.isNaN(at)) return true;
  const age = now.getTime() - at;
  // Rewrite when the record is a day old, when the clock went backwards,
  // and at once when what it says has changed (a package upgrade or
  // downgrade, or intents encryption switched on or off): an over-claiming
  // record must never wait out the day.
  return (
    age >= ANNOUNCE_REFRESH_MS ||
    age < 0 ||
    stamp.sealed !== sealed ||
    !Array.isArray(stamp.features) ||
    !sameFeatures(stamp.features, ACCEPTED_FEATURES)
  );
}

export async function beginReceive(args: BeginReceiveArgs): Promise<Receiver> {
  const now = args.now ?? new Date();
  const deviceId = await capabilityDeviceId(args.storage);
  const sealed = args.deriveKey !== undefined;

  let announce: AnnounceResult;
  if (!args.store) {
    announce = { status: 'no-store' };
  } else {
    try {
      const key = stampKey(args.app, args.transport);
      if (await needsWrite(args.storage, key, sealed, now)) {
        const written_at = now.toISOString();
        const features = [...ACCEPTED_FEATURES];
        const record = await sealCapabilityRecord(
          { v: CAPABILITY_RECORD_VERSION, device_id: deviceId, features, written_at },
          args.deriveKey,
        );
        await args.store.writeRecord(args.app, deviceId, record);
        const stamp: Stamp = { written_at, features, sealed };
        await args.storage.setItem(key, JSON.stringify(stamp));
        announce = { status: 'written' };
      } else {
        announce = { status: 'fresh' };
      }
    } catch (error) {
      announce = { status: 'failed', error };
    }
  }

  const deriveKey = args.deriveKey;
  return {
    deviceId,
    announce,
    async parse(raw: unknown): Promise<Envelope> {
      if (
        typeof raw === 'object' &&
        raw !== null &&
        (raw as Record<string, unknown>)['encrypted'] === true
      ) {
        if (!deriveKey) throw new NoKeyError();
        return parseEncryptedEnvelope(raw, deriveKey);
      }
      try {
        return parseEnvelope(raw);
      } catch (error) {
        throw new MalformedEnvelopeError(
          `invalid envelope: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}
