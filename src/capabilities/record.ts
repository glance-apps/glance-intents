// A receiving device's capability record: which protocol features it accepts,
// and when it last said so. One record per receiving device, per transport,
// stored beside the intents (see ./store.ts).
//
// The record holds a random device id, the feature list and a timestamp, plus
// `v`, the record format. Nothing else: no device names or models, nothing
// about the user's data. Which app it belongs to comes from where it is stored.
//
// Records get exactly the treatment intents get. With intents encryption on,
// a record is sealed with the same intents key and the same primitives as an
// encrypted envelope: a fresh 16-byte salt per record, `deriveKey(salt)`
// (pass `(salt) => deriveEnvelopeKey(cachedRootKey, salt)`, as for envelopes),
// then AES-256-GCM. With it off, the record is plain JSON, as the intents are.
//
// On the store, a record is a string: the JSON of the plain or sealed form.
// That string is the file body on the folder transports and the opaque blob on
// GLANCEvault.

import { z } from 'zod';

import {
  base64ToUint8Array,
  decryptAesGcm,
  encryptAesGcm,
  uint8ArrayToBase64,
} from '../crypto/aes-gcm.js';

export const CAPABILITY_RECORD_VERSION = 1 as const;

export type DeriveKey = (salt: Uint8Array<ArrayBuffer>) => Promise<CryptoKey>;

const timestamp = z.string().datetime({ offset: true });

// Unknown keys are stripped rather than refused, and `features` takes any
// name: a newer receiver may announce features this version has never heard
// of. Neither can make a sender use something a receiver did not list.
export const CapabilityRecordSchema = z.object({
  v: z.literal(CAPABILITY_RECORD_VERSION),
  device_id: z.string().min(1),
  features: z.array(z.string().min(1)),
  written_at: timestamp,
});

export type CapabilityRecord = z.infer<typeof CapabilityRecordSchema>;

// The sealed form. `written_at` is repeated in the clear so that a sender
// that cannot open the record can still tell whether it is within the
// announce window: an unreadable record in the window blocks every feature,
// an unreadable record outside it no longer counts.
export const SealedCapabilityRecordSchema = z.object({
  v: z.literal(CAPABILITY_RECORD_VERSION),
  encrypted: z.literal(true),
  written_at: timestamp,
  salt: z.string().min(1),
  iv: z.string().min(1),
  ciphertext: z.string().min(1),
});

export type SealedCapabilityRecord = z.infer<typeof SealedCapabilityRecordSchema>;

/**
 * Serializes a record for the store: plain JSON when `deriveKey` is absent
 * (intents encryption off), sealed when it is given.
 */
export async function sealCapabilityRecord(
  record: CapabilityRecord,
  deriveKey?: DeriveKey,
): Promise<string> {
  const validated = CapabilityRecordSchema.parse(record);
  if (!deriveKey) return JSON.stringify(validated);

  const salt = globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const key = await deriveKey(salt);
  const { ciphertext, iv } = await encryptAesGcm(JSON.stringify(validated), key);
  const sealed: SealedCapabilityRecord = {
    v: CAPABILITY_RECORD_VERSION,
    encrypted: true,
    written_at: validated.written_at,
    salt: uint8ArrayToBase64(salt),
    iv,
    ciphertext,
  };
  return JSON.stringify(sealed);
}

/**
 * A record as a sender sees it. `readable: false` is a record the sender
 * could not open (no key, wrong key, unknown format or corrupt contents):
 * it is treated as a receiver that supports nothing.
 */
export type OpenedCapabilityRecord =
  | { readable: true; device_id: string; features: readonly string[]; written_at: string }
  | { readable: false; written_at: string };

const placeable = z.object({ written_at: timestamp });

/**
 * Opens one stored record. Returns null for a blob that carries no valid
 * `written_at` (not JSON, or not a record at all): it cannot be placed in the
 * announce window, so it is ignored rather than allowed to block a feature
 * forever. Never throws.
 */
export async function openCapabilityRecord(
  blob: string,
  deriveKey?: DeriveKey,
): Promise<OpenedCapabilityRecord | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(blob);
  } catch {
    return null;
  }
  const outer = placeable.safeParse(raw);
  if (!outer.success) return null;
  const unreadable: OpenedCapabilityRecord = {
    readable: false,
    written_at: outer.data.written_at,
  };

  if ((raw as Record<string, unknown>)['encrypted'] === true) {
    const sealed = SealedCapabilityRecordSchema.safeParse(raw);
    if (!sealed.success || !deriveKey) return unreadable;
    try {
      const key = await deriveKey(base64ToUint8Array(sealed.data.salt));
      const inner = CapabilityRecordSchema.safeParse(
        JSON.parse(await decryptAesGcm(sealed.data.ciphertext, sealed.data.iv, key)),
      );
      return inner.success ? toReadable(inner.data) : unreadable;
    } catch {
      return unreadable;
    }
  }

  const plain = CapabilityRecordSchema.safeParse(raw);
  return plain.success ? toReadable(plain.data) : unreadable;
}

function toReadable(record: CapabilityRecord): OpenedCapabilityRecord {
  return {
    readable: true,
    device_id: record.device_id,
    features: record.features,
    written_at: record.written_at,
  };
}
