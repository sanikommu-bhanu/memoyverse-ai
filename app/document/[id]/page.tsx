"use client";
import { useCallback, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { getAuthHeader } from "@/lib/firebase";

/**
 * Document detail.
 *
 * Shows what the document contributed to the knowledge base and the verbatim
 * sentence behind each extracted fact. That evidence is the answer to "why does
 * the system believe this about me?", and it is the reason the extraction
 * pipeline records quotes at all.
 *
 * Failed documents are shown as failed, with the real error and a retry — the
 * previous version rendered them identically to successful ones, so a document
 * that never produced any knowledge looked like it had.
 */

const CAT_ICONS: Record<string,string> = {
  Certifications:"🏅", Projects:"🚀", Internships:"💼", Skills:"⚡",
  Academics:"🔬", Achievements:"🏆", Resume:"📄", Other:"📌",
};

const ENTITY_ICONS: Record<string,string> = {
  skill:"⚡", technology:"🛠", project:"🚀", experience:"💼",
  education:"🎓", certification:"🏅", achievement:"🏆",
  organization:"🏢", role:"👤", link:"🔗",
};

const SOURCE_LABELS: Record<string,string> = {
  upload:"Upload", github:"GitHub", drive:"Google Drive",
  onedrive:"OneDrive", linkedin:"LinkedIn", profile:"Profile",
};

export default function DocDetail() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [doc, setDoc] = useState<any>(null);
  const [entities, setEntities] = useState<any[]>([]);
  const [related, setRelated] = useState<any[]>([]);
  const [error, setError] = useState("");
  const [retrying, setRetrying] = useState(false);
  const [showText, setShowText] = useState(false);

  const load = useCallback(async () => {
    const headers = await getAuthHeader();
    const res = await fetch(`/api/documents/${id}`, { headers });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      setError(d.error || "Could not load this document.");
      return;
    }
    const data = await res.json();
    setDoc(data.doc);
    setEntities(data.entities ?? []);

    // Documents that share an entity with this one — a real link through the
    // graph, not a guess from matching category names.
    const ids = new Set((data.entities ?? []).map((e: any) => e.id));
    const all = await fetch("/api/documents", { headers }).then((r) => r.json());
    const others = (all.docs ?? []).filter((d: any) => d.id !== id);
    const scored = await Promise.all(
      others.slice(0, 40).map(async (other: any) => ({
        doc: other,
        shared: (other.entities?.skills ?? []).filter((s: string) =>
          [...ids].some((eid) => String(eid).endsWith(s.toLowerCase().replace(/[^a-z0-9+#]/g, ""))),
        ).length,
      })),
    );
    setRelated(scored.filter((s) => s.shared > 0).sort((a, b) => b.shared - a.shared).slice(0, 3));
  }, [id]);

  useEffect(() => { load(); }, [load]);

  const retry = async () => {
    setRetrying(true);
    setError("");
    try {
      const headers: any = { "Content-Type": "application/json", ...(await getAuthHeader()) };
      const res = await fetch("/api/documents/reprocess", {
        method: "POST", headers, body: JSON.stringify({ id }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || "Retry failed");
      }
      // Drain the progress stream, then reload with the final state.
      const reader = res.body?.getReader();
      if (reader) { while (true) { const { done } = await reader.read(); if (done) break; } }
      await load();
    } catch (e: any) {
      setError(e?.message || "Retry failed");
    } finally {
      setRetrying(false);
    }
  };

  const del = async () => {
    if (!confirm("Delete this document? Anything it was the only evidence for will be removed from your knowledge base too.")) return;
    const headers: any = { "Content-Type": "application/json", ...(await getAuthHeader()) };
    await fetch("/api/documents", { method: "DELETE", headers, body: JSON.stringify({ id }) });
    router.push("/home");
  };

  if (error && !doc) return (
    <div style={{minHeight:"100dvh",display:"flex",alignItems:"center",justifyContent:"center",padding:32,textAlign:"center"}}>
      <div>
        <p style={{fontWeight:600,color:"#111",marginBottom:8}}>{error}</p>
        <button onClick={()=>router.push("/home")} className="btn btn-primary" style={{fontSize:13}}>Back home</button>
      </div>
    </div>
  );

  if (!doc) return (
    <div style={{minHeight:"100dvh",display:"flex",alignItems:"center",justifyContent:"center"}}>
      <div className="anim-spin" style={{width:36,height:36,border:"3px solid #EAEAEA",borderTopColor:"#111",borderRadius:"50%"}}/>
    </div>
  );

  const failed = doc.stage === "failed";
  const processing = doc.stage !== "completed" && !failed;

  /** Entities grouped by type for display. */
  const grouped = entities.reduce<Record<string, any[]>>((acc, e) => {
    (acc[e.type] ??= []).push(e);
    return acc;
  }, {});

  return (
    <div style={{minHeight:"100dvh",background:"#fff",padding:"56px 20px 20px"}}>
      {/* Header */}
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:24}}>
        <button onClick={()=>router.back()} style={{background:"none",border:"none",cursor:"pointer",display:"flex",alignItems:"center",gap:6,color:"#111",fontWeight:500,fontSize:14}}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#111" strokeWidth="2"><path d="m15 18-6-6 6-6"/></svg>
          Document Overview
        </button>
        <button onClick={del} style={{background:"none",border:"none",cursor:"pointer",fontSize:13,color:"#DC2626",fontWeight:500}}>Delete</button>
      </div>

      {error && (
        <div style={{background:"#FEF2F2",border:"1px solid #FECACA",borderRadius:16,padding:"12px 16px",marginBottom:16,fontSize:13,color:"#DC2626"}}>{error}</div>
      )}

      {/* Processing state — only shown when it is not a plain success */}
      {(failed || processing) && (
        <div style={{
          background: failed ? "#FEF2F2" : "#FFFBEB",
          border: `1px solid ${failed ? "#FECACA" : "#FDE68A"}`,
          borderRadius:20,padding:16,marginBottom:16,
        }}>
          <p style={{fontWeight:700,fontSize:13,color:failed?"#B91C1C":"#92400E",margin:0}}>
            {failed ? "Processing failed" : doc.stageMessage || "Processing"}
          </p>
          {doc.error && (
            <p style={{fontSize:12,color:failed?"#B91C1C":"#92400E",margin:"6px 0 0",lineHeight:1.5}}>{doc.error}</p>
          )}
          {doc.canReprocess && (
            <button onClick={retry} disabled={retrying}
              style={{marginTop:12,background:"#111",color:"#fff",border:"none",borderRadius:12,padding:"8px 16px",fontSize:12,fontWeight:600,cursor:retrying?"default":"pointer",opacity:retrying?0.7:1}}>
              {retrying ? "Retrying…" : `Retry (attempt ${(doc.attempts ?? 0) + 1})`}
            </button>
          )}
          {!doc.canReprocess && failed && (
            <p style={{fontSize:12,color:"#B91C1C",margin:"8px 0 0"}}>
              No text was extracted, so this cannot be retried — upload the original file again.
            </p>
          )}
        </div>
      )}

      {/* Hero card */}
      <div className="soft-card" style={{marginBottom:16}}>
        <div style={{display:"flex",alignItems:"flex-start",gap:14}}>
          <div style={{width:52,height:52,background:"#fff",border:"1px solid #EAEAEA",borderRadius:16,display:"flex",alignItems:"center",justifyContent:"center",fontSize:26,flexShrink:0}}>
            {CAT_ICONS[doc.cat]||"📌"}
          </div>
          <div style={{flex:1,minWidth:0}}>
            <h2 style={{fontSize:17,fontWeight:700,color:"#111",margin:0,lineHeight:1.3}}>{doc.title}</h2>
            <p style={{fontSize:11,color:"#9A9A9E",margin:"4px 0 0",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{doc.fileName}</p>
          </div>
          {doc.stage === "completed" && (
            <div style={{textAlign:"right",flexShrink:0}}>
              <div style={{fontSize:10,color:"#9A9A9E"}}>Confidence</div>
              <div style={{fontSize:18,fontWeight:800,color:"#16a34a"}}>{doc.confidence}%</div>
            </div>
          )}
        </div>
      </div>

      {/* Info grid */}
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:16}}>
        {[
          {l:"Type",v:doc.cat},
          {l:"Year",v:doc.year},
          {l:"Uploaded",v:new Date(doc.uploadedAt).toLocaleDateString()},
          {l:"Source",v:SOURCE_LABELS[doc.sourceType]||doc.sourceType},
          {l:"Entities",v:String(doc.entityCount ?? entities.length)},
          {l:"Search chunks",v:String(doc.chunkCount ?? 0)},
        ].map(r=>(
          <div key={r.l} className="card-sm" style={{padding:"12px 14px"}}>
            <div style={{fontSize:10,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,marginBottom:3}}>{r.l}</div>
            <div style={{fontSize:13,fontWeight:600,color:"#111"}}>{r.v}</div>
          </div>
        ))}
      </div>

      {/* Summary */}
      {doc.summary && (
        <div className="card-sm" style={{marginBottom:16}}>
          <div style={{fontSize:10,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,marginBottom:8,fontWeight:600}}>Summary</div>
          <p style={{fontSize:13,color:"#6B6B6F",lineHeight:1.65,margin:0}}>{doc.summary}</p>
        </div>
      )}

      {/* Extracted entities, with the evidence for each */}
      {entities.length > 0 ? (
        Object.entries(grouped).map(([type, list]) => (
          <div key={type} className="card-sm" style={{marginBottom:16}}>
            <div style={{fontSize:10,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,marginBottom:10,fontWeight:600}}>
              {ENTITY_ICONS[type] || "•"} {type}{list.length>1?"s":""} ({list.length})
            </div>
            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              {list.map((e:any)=>{
                const quote = e.evidence?.find((ev:any)=>ev.quote && ev.docId===doc.id)?.quote;
                return (
                  <div key={e.id}>
                    <span onClick={()=>router.push(`/search?q=${encodeURIComponent(e.name)}`)}
                      className="tag" style={{cursor:"pointer"}}>{e.name}</span>
                    {quote && (
                      <p style={{fontSize:11,color:"#9A9A9E",margin:"5px 0 0",fontStyle:"italic",lineHeight:1.5}}>
                        “{quote.slice(0,200)}{quote.length>200?"…":""}”
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))
      ) : doc.stage === "completed" && (
        <div className="card-sm" style={{marginBottom:16}}>
          <p style={{fontSize:13,color:"#6B6B6F",margin:0,lineHeight:1.6}}>
            This document was processed but no professional entities were found in it — no skills,
            projects, roles or credentials it could quote. Its text is still searchable.
          </p>
        </div>
      )}

      {/* Extracted text */}
      {doc.rawText && (
        <div className="card-sm" style={{marginBottom:16}}>
          <button onClick={()=>setShowText(v=>!v)}
            style={{background:"none",border:"none",padding:0,cursor:"pointer",fontSize:10,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,fontWeight:600}}>
            Extracted text {showText ? "▲" : "▼"}
          </button>
          {showText && (
            <pre style={{fontSize:11,color:"#6B6B6F",lineHeight:1.6,margin:"10px 0 0",whiteSpace:"pre-wrap",wordBreak:"break-word",maxHeight:300,overflowY:"auto"}}>
              {doc.rawText}
            </pre>
          )}
        </div>
      )}

      {/* Related through shared entities */}
      {related.length > 0 && (
        <div>
          <div style={{fontSize:10,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,marginBottom:10,fontWeight:600}}>Linked To</div>
          <div style={{display:"flex",flexDirection:"column",gap:8}}>
            {related.map(({doc:r,shared}:any)=>(
              <div key={r.id} onClick={()=>router.push(`/document/${r.id}`)}
                style={{display:"flex",alignItems:"center",gap:12,padding:"12px 14px",background:"#F5F5F7",borderRadius:16,cursor:"pointer"}}>
                <span style={{fontSize:18}}>{CAT_ICONS[r.cat]||"📌"}</span>
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontSize:13,fontWeight:500,color:"#111",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{r.title}</div>
                  <div style={{fontSize:11,color:"#9A9A9E"}}>{shared} shared skill{shared===1?"":"s"}</div>
                </div>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#9A9A9E" strokeWidth="2"><path d="m9 18 6-6-6-6"/></svg>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
