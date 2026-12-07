import { describe, expect, it, vi } from 'vitest';

import {
  type CapabilityDeviceStorage,
  type CapabilityStore,
  type OpenedCapabilityRecord,
  beginReceive,
  capabilitiesDir,
  capabilitiesPath,
  capabilityDeviceId,
  featuresAvailable,
  featuresAvailableOn,
  openCapabilityRecord,
  parseVaultCapabilityList,
  sealCapabilityRecord,
  vaultCapabilityListPath,
  vaultCapabilityPath,
  vaultCapabilityPutBody,
} from '../capabilities/index.js';
import {
  ACCEPTED_FEATURES,
  ANNOUNCE_REFRESH_MS,
  ANNOUNCE_WINDOW_MS,
  INTENT_RETENTION_MS,
  PROTOCOL_FEATURES,
  SOURCE_APPS,
} from '../constants/index.js';
import { MalformedEnvelopeError, NoKeyError, WrongKeyError } from '../crypto/errors.js';
import { CreateSchema } from '../schemas/v1/index.js';
import { buildEncryptedEnvelope, buildEnvelope } from '../webdav/index.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-07T12:00:00Z');
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const KIND = PROTOCOL_FEATURES.CREATE_SOURCE_ENTITY_KIND;
const UNTIMED = PROTOCOL_FEATURES.CREATE_DURATION_UNTIMED;

async function makeDeriveKey(): Promise<(salt: Uint8Array) => Promise<CryptoKey>> {
  const key = await globalThis.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  return () => Promise.resolve(key);
}

function memoryStorage(): CapabilityDeviceStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

function memoryStore(): CapabilityStore & { records: Map<string, string> } {
  const records = new Map<string, string>();
  return {
    records,
    readRecords: (app) =>
      Promise.resolve(
        [...records.entries()].filter(([k]) => k.startsWith(`${app}/`)).map(([, v]) => v),
      ),
    writeRecord: (app, deviceId, record) => {
      records.set(`${app}/${deviceId}`, record);
      return Promise.resolve();
    },
  };
}

const readable = (features: string[], writtenAgo = 0): OpenedCapabilityRecord => ({
  readable: true,
  device_id: 'dev-0001',
  features,
  written_at: ago(writtenAgo),
});

describe('retention constants', () => {
  it('derives the announce window from retention', () => {
    expect(INTENT_RETENTION_MS).toBe(30 * DAY);
    expect(ANNOUNCE_WINDOW_MS).toBe(15 * DAY);
    expect(ANNOUNCE_REFRESH_MS).toBe(DAY);
  });
});

describe('ACCEPTED_FEATURES', () => {
  it('lists only known features', () => {
    for (const f of ACCEPTED_FEATURES) {
      expect(Object.values(PROTOCOL_FEATURES)).toContain(f);
    }
  });

  // Announcing a feature the schemas refuse is exactly the loss negotiation
  // exists to prevent: pin each accepted feature to a payload that uses it.
  it('is backed by the schemas', () => {
    const uses: Record<string, object> = {
      [KIND]: {
        title: 'x',
        source_app: 'app.lastglance',
        source_entity_id: 'chore_1',
        source_entity_kind: 'chore',
      },
      [UNTIMED]: { title: 'x', due: '2026-12-08', duration: 45 },
    };
    for (const f of ACCEPTED_FEATURES) {
      expect(uses[f], `no schema check for ${f}`).toBeDefined();
      expect(CreateSchema.safeParse(uses[f]).success).toBe(true);
    }
  });
});

describe('capability records', () => {
  const record = { v: 1 as const, device_id: 'dev-0001', features: [KIND], written_at: ago(0) };

  it('round-trips a plain record', async () => {
    const blob = await sealCapabilityRecord(record);
    expect(JSON.parse(blob)).toEqual(record);
    expect(await openCapabilityRecord(blob)).toEqual({
      readable: true,
      device_id: 'dev-0001',
      features: [KIND],
      written_at: record.written_at,
    });
  });

  it('round-trips a sealed record, leaving only v and written_at in the clear', async () => {
    const deriveKey = await makeDeriveKey();
    const blob = await sealCapabilityRecord(record, deriveKey);
    const outer = JSON.parse(blob) as Record<string, unknown>;
    expect(Object.keys(outer).sort()).toEqual(
      ['ciphertext', 'encrypted', 'iv', 'salt', 'v', 'written_at'].sort(),
    );
    expect(blob).not.toContain('dev-0001');
    expect(blob).not.toContain(KIND);
    expect(await openCapabilityRecord(blob, deriveKey)).toMatchObject({
      readable: true,
      features: [KIND],
    });
  });

  it('opens a sealed record without the key, or with the wrong key, as unreadable', async () => {
    const blob = await sealCapabilityRecord(record, await makeDeriveKey());
    const unreadable = { readable: false, written_at: record.written_at };
    expect(await openCapabilityRecord(blob)).toEqual(unreadable);
    expect(await openCapabilityRecord(blob, await makeDeriveKey())).toEqual(unreadable);
  });

  it('opens an unknown format with a timestamp as unreadable', async () => {
    const blob = JSON.stringify({ v: 2, written_at: record.written_at, stuff: true });
    expect(await openCapabilityRecord(blob)).toEqual({
      readable: false,
      written_at: record.written_at,
    });
  });

  it('ignores blobs that cannot be placed in time', async () => {
    expect(await openCapabilityRecord('not json')).toBeNull();
    expect(await openCapabilityRecord('{"v":1}')).toBeNull();
  });

  it('keeps feature names it does not know', async () => {
    const blob = JSON.stringify({ ...record, features: [KIND, 'notify.future'], extra: 1 });
    expect(await openCapabilityRecord(blob)).toMatchObject({ features: [KIND, 'notify.future'] });
  });
});

describe('featuresAvailable', () => {
  it('needs at least one record in the window', () => {
    expect(featuresAvailable([], [KIND], NOW)).toBe(false);
    expect(featuresAvailable([readable([KIND], 16 * DAY)], [KIND], NOW)).toBe(false);
    expect(featuresAvailable([null], [KIND], NOW)).toBe(false);
  });

  it('allows when every record in the window lists every feature', () => {
    const records = [readable([KIND, UNTIMED]), readable([KIND], 14 * DAY)];
    expect(featuresAvailable(records, [KIND], NOW)).toBe(true);
    expect(featuresAvailable(records, [KIND, UNTIMED], NOW)).toBe(false);
  });

  it('is blocked by one old device in the window', () => {
    expect(featuresAvailable([readable([KIND]), readable([], DAY)], [KIND], NOW)).toBe(false);
  });

  it('stops counting a device once it leaves the window', () => {
    expect(featuresAvailable([readable([KIND]), readable([], 16 * DAY)], [KIND], NOW)).toBe(true);
  });

  it('treats an unreadable record in the window as supporting nothing', () => {
    const locked: OpenedCapabilityRecord = { readable: false, written_at: ago(DAY) };
    expect(featuresAvailable([readable([KIND]), locked], [KIND], NOW)).toBe(false);
    const stale: OpenedCapabilityRecord = { readable: false, written_at: ago(20 * DAY) };
    expect(featuresAvailable([readable([KIND]), stale], [KIND], NOW)).toBe(true);
  });

  it('allows an empty feature list', () => {
    expect(featuresAvailable([], [], NOW)).toBe(true);
  });
});

describe('store paths', () => {
  it('builds folder paths beside the events folder', () => {
    expect(capabilitiesDir(SOURCE_APPS.DAYGLANCE)).toBe('GLANCE/capabilities/app.dayglance/');
    expect(capabilitiesPath(SOURCE_APPS.DAYGLANCE, '0b7c9f6e-1d2a-4c3b-8e5f-6a7b8c9d0e1f')).toBe(
      'GLANCE/capabilities/app.dayglance/0b7c9f6e-1d2a-4c3b-8e5f-6a7b8c9d0e1f.json',
    );
  });

  it('builds vault paths', () => {
    expect(vaultCapabilityPath('app.dayglance', 'dev-00001')).toBe(
      '/capabilities/app.dayglance/dev-00001',
    );
    expect(vaultCapabilityListPath('app.dayglance')).toBe('/capabilities?app=app.dayglance');
  });

  it('builds the vault list path with the account, the PUT body, and parses the list', () => {
    expect(vaultCapabilityListPath('app.dayglance', 'house 1')).toBe(
      '/capabilities?app=app.dayglance&accountId=house%201',
    );
    expect(vaultCapabilityPutBody('house-1', '{"v":1}')).toEqual({
      accountId: 'house-1',
      record: '{"v":1}',
    });
    expect(() => vaultCapabilityPutBody(' ', '{}')).toThrow();
    expect(parseVaultCapabilityList({ records: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(parseVaultCapabilityList({ records: [] })).toEqual([]);
    expect(() => parseVaultCapabilityList({ rows: [] })).toThrow();
    expect(() => parseVaultCapabilityList({ records: [1] })).toThrow();
  });

  it('refuses ids that are not a single safe path segment', () => {
    expect(() => capabilitiesDir('../etc')).toThrow();
    expect(() => capabilitiesPath('app.dayglance', '../../x')).toThrow();
    expect(() => vaultCapabilityPath('app.dayglance', 'a/b')).toThrow();
  });
});

describe('beginReceive', () => {
  const app = SOURCE_APPS.DAYGLANCE;

  it('writes this device’s record before returning, then only once a day', async () => {
    const storage = memoryStorage();
    const store = memoryStore();
    const first = await beginReceive({ app, transport: 'webdav', store, storage, now: NOW });
    expect(first.announce).toEqual({ status: 'written' });
    const [blob] = await store.readRecords(app);
    expect(await openCapabilityRecord(blob!)).toEqual({
      readable: true,
      device_id: first.deviceId,
      features: [...ACCEPTED_FEATURES],
      written_at: NOW.toISOString(),
    });

    const later = new Date(NOW.getTime() + DAY - 1);
    const again = await beginReceive({ app, transport: 'webdav', store, storage, now: later });
    expect(again.announce).toEqual({ status: 'fresh' });
    expect(again.deviceId).toBe(first.deviceId);

    const nextDay = new Date(NOW.getTime() + DAY);
    const refreshed = await beginReceive({
      app,
      transport: 'webdav',
      store,
      storage,
      now: nextDay,
    });
    expect(refreshed.announce).toEqual({ status: 'written' });
    expect(store.records.size).toBe(1);
  });

  it('announces separately per transport', async () => {
    const storage = memoryStorage();
    const webdav = memoryStore();
    const vault = memoryStore();
    await beginReceive({ app, transport: 'webdav', store: webdav, storage, now: NOW });
    const r = await beginReceive({ app, transport: 'vault', store: vault, storage, now: NOW });
    expect(r.announce).toEqual({ status: 'written' });
    expect(vault.records.size).toBe(1);
  });

  it('rewrites at once when the announced features change', async () => {
    const storage = memoryStorage();
    const store = memoryStore();
    await beginReceive({ app, transport: 'webdav', store, storage, now: NOW });
    const key = [...storage.data.keys()].find((k) => k.includes('.announced.'))!;
    storage.data.set(
      key,
      JSON.stringify({ written_at: NOW.toISOString(), features: [KIND, 'x.y'], sealed: false }),
    );
    const r = await beginReceive({ app, transport: 'webdav', store, storage, now: NOW });
    expect(r.announce).toEqual({ status: 'written' });
  });

  it('rewrites at once when encryption is switched on, and seals the record', async () => {
    const storage = memoryStorage();
    const store = memoryStore();
    const deriveKey = await makeDeriveKey();
    await beginReceive({ app, transport: 'webdav', store, storage, now: NOW });
    const r = await beginReceive({ app, transport: 'webdav', store, storage, deriveKey, now: NOW });
    expect(r.announce).toEqual({ status: 'written' });
    const [blob] = await store.readRecords(app);
    expect(JSON.parse(blob!)).toMatchObject({ encrypted: true });
    expect(await openCapabilityRecord(blob!, deriveKey)).toMatchObject({ readable: true });
  });

  it('reports a failed write without blocking the poll, and retries next time', async () => {
    const storage = memoryStorage();
    const store = memoryStore();
    const error = new Error('offline');
    const write = vi.spyOn(store, 'writeRecord').mockRejectedValueOnce(error);
    const r = await beginReceive({ app, transport: 'webdav', store, storage, now: NOW });
    expect(r.announce).toEqual({ status: 'failed', error });
    const env = buildEnvelope({
      action: 'create',
      emittedBy: 'app.lastglance',
      payload: { title: 'x' },
    });
    await expect(r.parse(env)).resolves.toEqual(env);

    const retry = await beginReceive({ app, transport: 'webdav', store, storage, now: NOW });
    expect(retry.announce).toEqual({ status: 'written' });
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('announces nothing without a store', async () => {
    const r = await beginReceive({
      app,
      transport: 'vault',
      store: null,
      storage: memoryStorage(),
    });
    expect(r.announce).toEqual({ status: 'no-store' });
  });

  it('keeps one device id, even across concurrent first calls', async () => {
    const storage = memoryStorage();
    const [a, b] = await Promise.all([capabilityDeviceId(storage), capabilityDeviceId(storage)]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
  });

  describe('parse', () => {
    it('parses plaintext and encrypted envelopes', async () => {
      const deriveKey = await makeDeriveKey();
      const r = await beginReceive({
        app,
        transport: 'webdav',
        store: null,
        storage: memoryStorage(),
        deriveKey,
      });
      const payload = { title: 'Water plants', due: '2026-12-08', duration: 20 };
      const plain = buildEnvelope({ action: 'create', emittedBy: 'app.lastglance', payload });
      expect(await r.parse(plain)).toEqual(plain);
      const sealed = await buildEncryptedEnvelope(
        { action: 'create', emittedBy: 'app.lastglance', payload },
        deriveKey,
      );
      expect((await r.parse(sealed)).payload).toEqual(payload);
    });

    it('throws MalformedEnvelopeError, NoKeyError and WrongKeyError', async () => {
      const deriveKey = await makeDeriveKey();
      const sealed = await buildEncryptedEnvelope(
        { action: 'create', emittedBy: 'app.lastglance', payload: { title: 'x' } },
        deriveKey,
      );
      const noKey = await beginReceive({
        app,
        transport: 'webdav',
        store: null,
        storage: memoryStorage(),
      });
      await expect(noKey.parse({ schema_version: 1 })).rejects.toBeInstanceOf(
        MalformedEnvelopeError,
      );
      await expect(noKey.parse(sealed)).rejects.toBeInstanceOf(NoKeyError);
      const wrong = await beginReceive({
        app,
        transport: 'webdav',
        store: null,
        storage: memoryStorage(),
        deriveKey: await makeDeriveKey(),
      });
      await expect(wrong.parse(sealed)).rejects.toBeInstanceOf(WrongKeyError);
    });
  });
});

describe('featuresAvailableOn (end to end)', () => {
  const app = SOURCE_APPS.DAYGLANCE;

  it('is false with no records, true once every receiver announced', async () => {
    const store = memoryStore();
    expect(await featuresAvailableOn({ app, stores: [store], features: [KIND], now: NOW })).toBe(
      false,
    );
    await beginReceive({ app, transport: 'webdav', store, storage: memoryStorage(), now: NOW });
    await beginReceive({ app, transport: 'webdav', store, storage: memoryStorage(), now: NOW });
    expect(await featuresAvailableOn({ app, stores: [store], features: [KIND], now: NOW })).toBe(
      true,
    );
    // Another app's records don't count.
    expect(
      await featuresAvailableOn({
        app: SOURCE_APPS.LIFEGLANCE,
        stores: [store],
        features: [KIND],
        now: NOW,
      }),
    ).toBe(false);
  });

  it('pools records across stores', async () => {
    const webdav = memoryStore();
    const vault = memoryStore();
    await beginReceive({
      app,
      transport: 'webdav',
      store: webdav,
      storage: memoryStorage(),
      now: NOW,
    });
    // A device on an older version announcing an empty list on the vault.
    await vault.writeRecord(
      app,
      'old-device-1',
      await sealCapabilityRecord({
        v: 1,
        device_id: 'old-device-1',
        features: [],
        written_at: ago(DAY),
      }),
    );
    expect(await featuresAvailableOn({ app, stores: [webdav], features: [KIND], now: NOW })).toBe(
      true,
    );
    expect(
      await featuresAvailableOn({ app, stores: [webdav, vault], features: [KIND], now: NOW }),
    ).toBe(false);
  });

  it('falls back when a store cannot be read, or there are no stores', async () => {
    const broken: CapabilityStore = {
      readRecords: () => Promise.reject(new Error('503')),
      writeRecord: () => Promise.resolve(),
    };
    const good = memoryStore();
    await beginReceive({
      app,
      transport: 'webdav',
      store: good,
      storage: memoryStorage(),
      now: NOW,
    });
    expect(
      await featuresAvailableOn({ app, stores: [good, broken], features: [KIND], now: NOW }),
    ).toBe(false);
    expect(await featuresAvailableOn({ app, stores: [], features: [KIND], now: NOW })).toBe(false);
  });

  it('treats sealed records the sender can’t open as unknown', async () => {
    const store = memoryStore();
    const deriveKey = await makeDeriveKey();
    await beginReceive({
      app,
      transport: 'webdav',
      store,
      storage: memoryStorage(),
      deriveKey,
      now: NOW,
    });
    expect(await featuresAvailableOn({ app, stores: [store], features: [KIND], now: NOW })).toBe(
      false,
    );
    expect(
      await featuresAvailableOn({ app, stores: [store], features: [KIND], deriveKey, now: NOW }),
    ).toBe(true);
  });
});
