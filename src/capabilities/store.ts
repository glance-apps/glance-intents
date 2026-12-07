import { z } from 'zod';

// Where capability records live. Transports stay app-owned, as for intents:
// the app wires this interface to its WebDAV, folder, iCloud or vault client.

/**
 * One transport's capability store. `readRecords` returns the stored strings
 * (file bodies, or vault blobs) of every device of `app`; `writeRecord`
 * replaces this device's record (last write wins).
 */
export interface CapabilityStore {
  readRecords(app: string): Promise<string[]>;
  writeRecord(app: string, deviceId: string, record: string): Promise<void>;
}

// Same shape CreateSchema accepts for source_app: reverse-DNS, lower case.
const APP_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
// Device ids the package generates are UUIDs; accept any id that is safe as a
// single path segment.
const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;

function checkApp(app: string): void {
  if (!APP_RE.test(app)) throw new Error(`invalid app id for capabilities: ${JSON.stringify(app)}`);
}

function checkDeviceId(deviceId: string): void {
  if (!DEVICE_ID_RE.test(deviceId)) {
    throw new Error(`invalid device id for capabilities: ${JSON.stringify(deviceId)}`);
  }
}

/**
 * The folder holding `app`'s records on the WebDAV, Direct Access folder and
 * iCloud events folder transports, relative to the same root as `GLANCE/events/`.
 * A sibling of the events folder, so no receiver ever lists or parses it.
 */
export function capabilitiesDir(app: string): string {
  checkApp(app);
  return `GLANCE/capabilities/${app}/`;
}

/** `GLANCE/capabilities/<app>/<deviceId>.json`. */
export function capabilitiesPath(app: string, deviceId: string): string {
  checkDeviceId(deviceId);
  return `${capabilitiesDir(app)}${deviceId}.json`;
}

/**
 * GLANCEvault: `PUT` this path with `vaultCapabilityPutBody(accountId, record)`
 * as the JSON body. The server keeps one record per account, app and device,
 * last write wins, and never reads it.
 */
export function vaultCapabilityPath(app: string, deviceId: string): string {
  checkApp(app);
  checkDeviceId(deviceId);
  return `/capabilities/${encodeURIComponent(app)}/${encodeURIComponent(deviceId)}`;
}

/** GLANCEvault: the JSON body of the `PUT` to `vaultCapabilityPath`. */
export function vaultCapabilityPutBody(
  accountId: string,
  record: string,
): { accountId: string; record: string } {
  if (accountId.trim() === '') throw new Error('accountId is required');
  return { accountId, record };
}

/**
 * GLANCEvault: `GET` this path for every record of `app`; read the response
 * with `parseVaultCapabilityList`. The server scopes every request by
 * `accountId`, so pass it (it is optional only for 1.6.0 compatibility).
 */
export function vaultCapabilityListPath(app: string, accountId?: string): string {
  checkApp(app);
  const query = `app=${encodeURIComponent(app)}`;
  return accountId === undefined
    ? `/capabilities?${query}`
    : `/capabilities?${query}&accountId=${encodeURIComponent(accountId)}`;
}

const VaultCapabilityListSchema = z.object({ records: z.array(z.string()) });

/**
 * GLANCEvault: the record strings from a `GET vaultCapabilityListPath`
 * response, `{ records: [...] }`. Throws on any other shape, so a store's
 * `readRecords` fails and the sender falls back to today's payload.
 */
export function parseVaultCapabilityList(raw: unknown): string[] {
  return VaultCapabilityListSchema.parse(raw).records;
}
