import { NextRequest, NextResponse } from "next/server";
import { ragChatStream } from "@/lib/rag";
import { getChat, addChat, clearChat } from "@/lib/hybridStore";
import { resolveUid, resolveUidLimited, isUidError } from "@/lib/authGuard";
import { validateChatQuestion, badRequest } from "@/lib/validate";
import { ChatMsg } from "@/lib/types";

export async function POST(req: NextRequest) {
  const uidOrError = await resolveUidLimited(req, "chat", 30, 5 * 60_000);
  if (isUidError(uidOrError)) return uidOrError;
  const uid = uidOrError;
  const body = await req.json().catch(() => null);
  const result = validateChatQuestion(body);
  if (result.error || !result.value) return badRequest(result.error || "Invalid question.");
  const question = result.value;
  const userMsg: ChatMsg = { id: `u${Date.now()}`, role: "user", content: question, at: new Date().toISOString() };
  try {
    await addChat(userMsg, uid);
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Failed to save message" }, { status: 500 });
  }

  // Server-Sent Events: sources arrive first, then token-by-token deltas,
  // then a final "done" event carrying the persisted assistant ChatMsg.
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (obj: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      let sources: ChatMsg["sources"] = [];
      try {
        for await (const evt of ragChatStream(question, uid)) {
          if (evt.type === "sources") { sources = evt.sources; send(evt); }
          else if (evt.type === "delta") { send(evt); }
          else if (evt.type === "done") {
            const aMsg: ChatMsg = {
              id: `a${Date.now()}`, role: "assistant", content: evt.answer,
              sources, grounded: evt.grounded, at: new Date().toISOString(),
            };
            await addChat(aMsg, uid);
            send({ type: "done", msg: aMsg });
          }
        }
      } catch (e: any) {
        send({ type: "error", error: e?.message || "Something went wrong." });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive" },
  });
}
export async function GET(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  try {
    return NextResponse.json({ chat: await getChat(uidOrError) });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Failed to load chat history" }, { status: 500 });
  }
}
export async function DELETE(req: NextRequest) {
  const uidOrError = await resolveUid(req);
  if (isUidError(uidOrError)) return uidOrError;
  try {
    await clearChat(uidOrError);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Failed to clear chat" }, { status: 500 });
  }
}
