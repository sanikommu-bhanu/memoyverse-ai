import { addNotification, getProfile } from "./hybridStore";
import { sendNotification } from "./firebaseAdmin";
import { AppNotification } from "./types";

/**
 * Records a real notification for a real product event (upload analyzed,
 * resume generated, import completed, ...) and pushes it via FCM if the user
 * has a registered device token. This is the single place events should flow
 * through — the previous implementation only ever wrote to the browser's
 * localStorage from a manual "send test" button, so nothing ever reached a
 * user's other devices or triggered a real push.
 */
export async function notifyUser(
  userId: string,
  title: string,
  body: string,
  type: AppNotification["type"] = "system"
): Promise<void> {
  const n: AppNotification = {
    id: `n${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title, body, type, at: new Date().toISOString(), read: false,
  };
  try {
    await addNotification(n, userId);
  } catch (e: any) {
    console.warn("[Notify] Failed to persist notification:", e?.message || e);
  }
  try {
    const profile = await getProfile(userId);
    if (profile?.fcmToken) {
      await sendNotification(profile.fcmToken, title, body, { type });
    }
  } catch (e: any) {
    console.warn("[Notify] FCM push failed:", e?.message || e);
  }
}
