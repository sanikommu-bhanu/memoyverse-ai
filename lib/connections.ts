/**
 * OAuth connections, scoped to the user who created them.
 *
 * This replaces the previous global token store, which had two defects that a
 * connection layer must not have:
 *
 *   1. It was not user-scoped. Tokens lived in one shared `tokens` object in a
 *      temp-directory JSON file, and `/api/profile` returned that object to
 *      whoever asked. One person connecting GitHub made every other account
 *      display "Connected", and the import endpoints would then run against the
 *      first person's token — a cross-account credential leak, not a UI bug.
 *
 *   2. It did not survive. A temp-directory file and a request-scoped cookie
 *      both disappear on a serverless platform, so a connection that genuinely
 *      succeeded would read back as absent on the next invocation. That is the
 *      "says connected but isn't" symptom.
 *
 * Connections are therefore keyed by uid in Firestore. The local JSON fallback
 * is still keyed by uid so the shapes match, but it is only reachable when
 * Firebase is not configured at all — the single-user local development case.
 */
import fs from "fs";
import path from "path";
import os from "os";
import { adminDB, isAdminConfigured } from "./firebaseAdmin";

export type Provider = "github" | "google" | "linkedin" | "microsoft";

export const PROVIDERS: Provider[] = ["github", "google", "linkedin", "microsoft"];

export function isProvider(value: string): value is Provider {
  return (PROVIDERS as string[]).includes(value);
}

export interface Connection {
  provider: Provider;
  accessToken: string;
  refreshToken?: string;
  scope?: string;
  /** The account the token belongs to, shown in Settings so the user can tell. */
  accountLabel?: string;
  connectedAt: string;
  /** ISO expiry when the provider returned one. */
  expiresAt?: string;
}

/** What the client is allowed to see: connection state, never the credential. */
export interface ConnectionSummary {
  provider: Provider;
  accountLabel?: string;
  connectedAt: string;
  scope?: string;
  expired: boolean;
}

export function toSummary(c: Connection): ConnectionSummary {
  return {
    provider: c.provider,
    ...(c.accountLabel ? { accountLabel: c.accountLabel } : {}),
    connectedAt: c.connectedAt,
    ...(c.scope ? { scope: c.scope } : {}),
    expired: Boolean(c.expiresAt && Date.parse(c.expiresAt) < Date.now()),
  };
}

// ─── Backends ────────────────────────────────────────────────────────────────

function firestoreActive(): boolean {
  return isAdminConfigured() && adminDB() !== null;
}

const LOCAL_DIR = path.join(os.tmpdir(), "memoryverse_data");
const LOCAL_FILE = path.join(LOCAL_DIR, "connections.json");

type LocalShape = Record<string, Record<string, Connection>>;

function readLocal(): LocalShape {
  try {
    if (!fs.existsSync(LOCAL_FILE)) return {};
    return JSON.parse(fs.readFileSync(LOCAL_FILE, "utf-8")) as LocalShape;
  } catch {
    return {};
  }
}

function writeLocal(data: LocalShape): void {
  if (!fs.existsSync(LOCAL_DIR)) fs.mkdirSync(LOCAL_DIR, { recursive: true });
  fs.writeFileSync(LOCAL_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
}

function doc(uid: string, provider: Provider) {
  const db = adminDB();
  if (!db) throw new Error("Firestore is not available");
  return db.collection("users").doc(uid).collection("connections").doc(provider);
}

// ─── API ─────────────────────────────────────────────────────────────────────

export async function setConnection(uid: string, connection: Connection): Promise<void> {
  if (firestoreActive()) {
    const payload: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(connection)) {
      if (v !== undefined) payload[k] = v;
    }
    await doc(uid, connection.provider).set(payload, { merge: false });
    return;
  }
  const all = readLocal();
  all[uid] = { ...(all[uid] ?? {}), [connection.provider]: connection };
  writeLocal(all);
}

export async function getConnection(uid: string, provider: Provider): Promise<Connection | null> {
  if (firestoreActive()) {
    const snap = await doc(uid, provider).get();
    return snap.exists ? (snap.data() as Connection) : null;
  }
  return readLocal()[uid]?.[provider] ?? null;
}

export async function deleteConnection(uid: string, provider: Provider): Promise<void> {
  if (firestoreActive()) {
    await doc(uid, provider).delete();
    return;
  }
  const all = readLocal();
  if (all[uid]) {
    delete all[uid][provider];
    writeLocal(all);
  }
}

/** Connection state for every provider, safe to return to the browser. */
export async function listConnections(uid: string): Promise<Record<string, ConnectionSummary>> {
  const out: Record<string, ConnectionSummary> = {};
  if (firestoreActive()) {
    const db = adminDB();
    if (!db) return out;
    const snap = await db.collection("users").doc(uid).collection("connections").get();
    for (const d of snap.docs) {
      const c = d.data() as Connection;
      if (c?.accessToken) out[c.provider] = toSummary(c);
    }
    return out;
  }
  for (const [provider, c] of Object.entries(readLocal()[uid] ?? {})) {
    if (c?.accessToken) out[provider] = toSummary(c);
  }
  return out;
}

/**
 * The access token for an authenticated request, or null.
 *
 * Returns null for an expired token rather than handing back a credential the
 * provider will reject, so callers report "reconnect" instead of a raw 401.
 */
export async function getAccessToken(uid: string, provider: Provider): Promise<string | null> {
  const c = await getConnection(uid, provider);
  if (!c?.accessToken) return null;
  if (c.expiresAt && Date.parse(c.expiresAt) < Date.now()) return null;
  return c.accessToken;
}
