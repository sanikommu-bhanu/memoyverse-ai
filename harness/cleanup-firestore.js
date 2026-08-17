/**
 * Removes harness test users from Firestore.
 *
 * The harnesses write under fixed synthetic uids. They clean up after
 * themselves on a successful run, but a timeout or a crash skips that — and a
 * misconfigured glob once pointed them at a live project. This reports what it
 * finds before deleting, so it can be run to check as well as to clean.
 *
 *   node harness/cleanup-firestore.js          # report only
 *   node harness/cleanup-firestore.js --delete # remove them
 */
const fs = require("fs");
const path = require("path");

const TEST_UIDS = [
  "profile-harness",
  "txn-harness",
  "harness-user-a",
  "harness-user-b",
  "jobs-user-a",
  "jobs-user-b",
  "iso-user-a",
  "iso-user-b",
];

const COLLECTIONS = ["documents", "entities", "relations", "chunks", "connections", "chat", "notifications"];

function loadEnv() {
  const file = path.resolve(__dirname, "..", ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=([\s\S]*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"([\s\S]*)"$/, "$1");
  }
}

async function main() {
  loadEnv();
  const doDelete = process.argv.includes("--delete");

  const { initializeApp, cert, getApps } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");

  if (!process.env.FIREBASE_ADMIN_PROJECT_ID) {
    console.log("Firebase Admin is not configured — nothing to check.");
    return;
  }

  const app = getApps()[0] ?? initializeApp({
    credential: cert({
      projectId: process.env.FIREBASE_ADMIN_PROJECT_ID,
      clientEmail: process.env.FIREBASE_ADMIN_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_ADMIN_PRIVATE_KEY.replace(/^"|"$/g, "").replace(/\\n/g, "\n"),
    }),
  });
  const db = getFirestore(app);

  let grandTotal = 0;
  for (const uid of TEST_UIDS) {
    const counts = {};
    let total = 0;
    for (const name of COLLECTIONS) {
      const snap = await db.collection("users").doc(uid).collection(name).get();
      if (snap.size) counts[name] = snap.size;
      total += snap.size;

      if (doDelete && snap.size) {
        // Batched, because a long CV can produce hundreds of entity documents.
        for (let i = 0; i < snap.docs.length; i += 400) {
          const batch = db.batch();
          for (const d of snap.docs.slice(i, i + 400)) batch.delete(d.ref);
          await batch.commit();
        }
      }
    }

    const profile = await db.collection("users").doc(uid).get();
    if (profile.exists) {
      total += 1;
      counts.profileDoc = 1;
      if (doDelete) await profile.ref.delete();
    }

    grandTotal += total;
    if (total) {
      console.log(`${doDelete ? "DELETED" : "FOUND  "} ${uid.padEnd(18)} ${JSON.stringify(counts)}`);
    }
  }

  if (!grandTotal) {
    console.log("No harness test data in Firestore. Nothing to clean.");
  } else if (!doDelete) {
    console.log(`\n${grandTotal} record(s) across harness uids. Re-run with --delete to remove them.`);
  } else {
    console.log(`\nRemoved ${grandTotal} record(s).`);
  }

  process.exit(0);
}

main().catch((e) => {
  console.error("cleanup failed:", e.message);
  process.exit(1);
});
