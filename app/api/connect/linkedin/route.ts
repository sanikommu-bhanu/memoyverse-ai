/**
 * LinkedIn import.
 *
 * LinkedIn's public OAuth product grants `openid profile email` only. That
 * scope returns a name, a profile picture and an email address — nothing else.
 * There is no access to positions, education, skills or the profile summary
 * without membership of LinkedIn's partner programme.
 *
 * So this endpoint imports exactly those fields into the user's profile and
 * says plainly what it cannot reach. The previous implementation created a
 * document titled "<name> — LinkedIn Profile" with a hard-coded headline of
 * "LinkedIn User" and ran it through the analyzer, which made the integration
 * look richer than it is while contributing nothing but a name.
 */
import { NextRequest, NextResponse } from "next/server";
import { getAccessToken } from "@/lib/connections";
import { linkedinFetch } from "@/lib/oauth";
import { resolveUidLimited, isUidError } from "@/lib/authGuard";
import { notifyUser } from "@/lib/notify";
import { getUserProfile, setUserProfile } from "@/lib/knowledge/store";

/** What the granted scope genuinely provides, reported to the client. */
const AVAILABLE_FIELDS = ["name", "email", "profile picture"];
const UNAVAILABLE_FIELDS = [
  "work experience",
  "education",
  "skills",
  "certifications",
  "profile summary",
  "connections",
];

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "connect_linkedin", 10, 10 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;

  const token = await getAccessToken(uid, "linkedin");
  if (!token) return NextResponse.json({ error: "LinkedIn not connected" }, { status: 401 });

  try {
    const info = await linkedinFetch("/userinfo", token);

    const name = [info.given_name, info.family_name].filter(Boolean).join(" ").trim();
    const email = typeof info.email === "string" ? info.email : "";
    const picture = typeof info.picture === "string" ? info.picture : "";

    if (!name && !email) {
      return NextResponse.json(
        { error: "LinkedIn returned no profile information for this account." },
        { status: 502 },
      );
    }

    // Only empty fields are filled. A name the user typed themselves is
    // authoritative over the one on their LinkedIn account.
    const existing = (await getUserProfile(uid)) ?? {
      name: "", email: "", title: "", location: "", bio: "",
    };
    const updated = {
      ...existing,
      name: existing.name || name,
      email: existing.email || email,
      ...(existing.avatar || picture ? { avatar: existing.avatar || picture } : {}),
    };

    const before = existing as unknown as Record<string, unknown>;
    const changedFields = Object.entries(updated)
      .filter(([k, v]) => v !== before[k])
      .map(([k]) => k);

    if (changedFields.length) {
      await setUserProfile(uid, updated);
      await notifyUser(
        uid,
        "LinkedIn connected",
        `Your ${changedFields.join(" and ")} ${changedFields.length === 1 ? "was" : "were"} imported from LinkedIn.`,
        "system",
      ).catch(() => {});
    }

    return NextResponse.json({
      ok: true,
      name: updated.name,
      email: updated.email,
      updatedFields: changedFields,
      available: AVAILABLE_FIELDS,
      unavailable: UNAVAILABLE_FIELDS,
      // Stated in the response so the UI never implies a full profile import.
      message:
        changedFields.length
          ? `Imported ${changedFields.join(", ")} from LinkedIn. LinkedIn's public API does not expose your experience, education or skills — export your profile as a PDF and upload it to bring those in.`
          : "Your profile already contains everything LinkedIn's public API exposes. To import your experience and education, download your LinkedIn profile as a PDF and upload it.",
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    const status = /401|403/.test(message) ? 401 : 502;
    return NextResponse.json(
      {
        error:
          status === 401
            ? "Your LinkedIn connection is no longer valid. Reconnect it in Settings."
            : `Could not reach LinkedIn: ${message}`,
      },
      { status },
    );
  }
}
