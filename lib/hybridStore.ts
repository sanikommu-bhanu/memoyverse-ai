/**
 * HybridStore — uses Firestore when Firebase is configured, falls back to
 * the local file-based store only when Firebase is NOT configured at all.
 * API routes import from here, not from store.ts.
 *
 * Important: when Firebase IS configured but a Firestore call itself fails
 * (network blip, disabled API, quota), we do NOT fall back to the local
 * store. The local store is a single shared file with no per-user scoping —
 * silently degrading into it on error would mix one user's data into a
 * bucket every other user's failed requests also land in. Errors are left
 * to propagate so the API route returns a real error instead of quietly
 * leaking data isolation.
 */
import { MemDoc, ChatMsg, Profile, OAuthTokens, AppNotification } from "./types";
import { db as localDB } from "./store";
import { adminDB, isAdminConfigured } from "./firebaseAdmin";

function fs() {
  return adminDB();
}

// ─── User context ────────────────────────────────────────────────────────────
// When Firebase is active we scope data per userId.
// When local, userId is ignored (single-user local file).
export const ANON = "local";

// ─── Documents ───────────────────────────────────────────────────────────────
export async function getDocs(userId = ANON): Promise<MemDoc[]> {
  const db = fs();
  if (db && isAdminConfigured()) {
    const snap = await db.collection("users").doc(userId).collection("docs")
      .orderBy("uploadedAt", "desc").limit(200).get();
    return snap.docs.map(d => d.data() as MemDoc);
  }
  return localDB.getDocs();
}

export async function getDoc(id: string, userId = ANON): Promise<MemDoc | undefined> {
  const db = fs();
  if (db && isAdminConfigured()) {
    const snap = await db.collection("users").doc(userId).collection("docs").doc(id).get();
    return snap.exists ? (snap.data() as MemDoc) : undefined;
  }
  return localDB.getDoc(id);
}

export async function addDoc(doc: MemDoc, userId = ANON): Promise<void> {
  const db = fs();
  if (db && isAdminConfigured()) {
    await db.collection("users").doc(userId).collection("docs").doc(doc.id).set(doc);
    return;
  }
  localDB.addDoc(doc);
}

export async function delDoc(id: string, userId = ANON): Promise<void> {
  const db = fs();
  if (db && isAdminConfigured()) {
    await db.collection("users").doc(userId).collection("docs").doc(id).delete();
    return;
  }
  localDB.delDoc(id);
}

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
export async function getProfile(userId = ANON): Promise<Profile | null> {
  const db = fs();
  if (db && isAdminConfigured()) {
    const snap = await db.collection("users").doc(userId).get();
    const data = snap.data();
    return data?.profile ?? null;
  }
  return localDB.getProfile();
}

export async function setProfile(profile: Profile, userId = ANON): Promise<void> {
  const db = fs();
  if (db && isAdminConfigured()) {
    await db.collection("users").doc(userId).set({ profile }, { merge: true });
    return;
  }
  localDB.setProfile(profile);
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
export async function wipeAll(userId = ANON): Promise<void> {
  const db = fs();
  if (db && isAdminConfigured()) {
    const [docsSnap, chatSnap, notifSnap] = await Promise.all([
      db.collection("users").doc(userId).collection("docs").get(),
      db.collection("users").doc(userId).collection("chat").get(),
      db.collection("users").doc(userId).collection("notifications").get(),
    ]);
    const batch = db.batch();
    docsSnap.docs.forEach(d => batch.delete(d.ref));
    chatSnap.docs.forEach(d => batch.delete(d.ref));
    notifSnap.docs.forEach(d => batch.delete(d.ref));
    batch.delete(db.collection("users").doc(userId));
    await batch.commit();
    return;
  }
  localDB.wipe();
}
