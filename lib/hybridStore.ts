/**
 * HybridStore — conversation, notifications and OAuth tokens.
 *
 * Uses Firestore when Firebase is configured, and the local file-based store
 * only when Firebase is NOT configured at all.
 *
 * Documents, entities, relations and chunks moved to lib/knowledge/store.ts
 * when the knowledge graph replaced the flat document model; what remains here
 * is the state that is not part of the knowledge base. Profile access is kept
 * as a thin re-export so there is still exactly one reader for it.
 *
 * Important: when Firebase IS configured but a Firestore call itself fails
 * (network blip, disabled API, quota), we do NOT fall back to the local
 * store. The local store is a single shared file with no per-user scoping —
 * silently degrading into it on error would mix one user's data into a
 * bucket every other user's failed requests also land in. Errors are left
 * to propagate so the API route returns a real error instead of quietly
 * leaking data isolation.
 */
import { ChatMsg, Profile, OAuthTokens, AppNotification } from "./types";
import { db as localDB } from "./store";
import { adminDB, isAdminConfigured } from "./firebaseAdmin";
import { getUserProfile, setUserProfile } from "./knowledge/store";

function fs() {
  return adminDB();
}

// ─── User context ────────────────────────────────────────────────────────────
// When Firebase is active we scope data per userId.
// When local, userId is ignored (single-user local file).
export const ANON = "local";

// ─── Chat ────────────────────────────────────────────────────────────────────
export async function getChat(userId = ANON): Promise<ChatMsg[]> {
  const db = fs();
  if (db && isAdminConfigured()) {
    const snap = await db.collection("users").doc(userId).collection("chat")
      .orderBy("at", "asc").limit(200).get();
    return snap.docs.map(d => d.data() as ChatMsg);
  }
  return localDB.getChat();
}

export async function addChat(msg: ChatMsg, userId = ANON): Promise<void> {
  const db = fs();
  if (db && isAdminConfigured()) {
    await db.collection("users").doc(userId).collection("chat").doc(msg.id).set(msg);
    return;
  }
  localDB.addChat(msg);
}

export async function clearChat(userId = ANON): Promise<void> {
  const db = fs();
  if (db && isAdminConfigured()) {
    const snap = await db.collection("users").doc(userId).collection("chat").get();
    const batch = db.batch();
    snap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
    return;
  }
  localDB.clearChat();
}

// ─── Profile ─────────────────────────────────────────────────────────────────
// Delegated to the knowledge store so the profile has exactly one reader and
// one writer. Two implementations of "where does the profile live" is how the
// resume ends up with a different name than the settings page shows.
export async function getProfile(userId = ANON): Promise<Profile | null> {
  return getUserProfile(userId);
}

export async function setProfile(profile: Profile, userId = ANON): Promise<void> {
  return setUserProfile(userId, profile);
}

// ─── Notifications ───────────────────────────────────────────────────────────
export async function getNotifications(userId = ANON): Promise<AppNotification[]> {
  const db = fs();
  if (db && isAdminConfigured()) {
    const snap = await db.collection("users").doc(userId).collection("notifications")
      .orderBy("at", "desc").limit(100).get();
    return snap.docs.map(d => d.data() as AppNotification);
  }
  return localDB.getNotifications();
}

export async function addNotification(n: AppNotification, userId = ANON): Promise<void> {
  const db = fs();
  if (db && isAdminConfigured()) {
    await db.collection("users").doc(userId).collection("notifications").doc(n.id).set(n);
    return;
  }
  localDB.addNotification(n);
}

export async function clearNotifications(userId = ANON): Promise<void> {
  const db = fs();
  if (db && isAdminConfigured()) {
    const snap = await db.collection("users").doc(userId).collection("notifications").get();
    const batch = db.batch();
    snap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
    return;
  }
  localDB.clearNotifications();
}

// ─── OAuth tokens (always local — never store OAuth tokens in Firestore) ─────
export function getTokens(): OAuthTokens { return localDB.getTokens(); }
export function setToken(p: keyof OAuthTokens, t: string) { localDB.setToken(p, t); }

// ─── Wipe ────────────────────────────────────────────────────────────────────
/**
 * Clears conversation and notifications. The knowledge base is wiped separately
 * by wipeKnowledge() in lib/knowledge/store.ts — the "delete everything" action
 * calls both, and keeping them separate means clearing chat history cannot
 * accidentally take a user's documents with it.
 */
export async function wipeAll(userId = ANON): Promise<void> {
  const db = fs();
  if (db && isAdminConfigured()) {
    const [chatSnap, notifSnap] = await Promise.all([
      db.collection("users").doc(userId).collection("chat").get(),
      db.collection("users").doc(userId).collection("notifications").get(),
    ]);
    const batch = db.batch();
    chatSnap.docs.forEach(d => batch.delete(d.ref));
    notifSnap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
    return;
  }
  localDB.clearChat();
  localDB.clearNotifications();
}
