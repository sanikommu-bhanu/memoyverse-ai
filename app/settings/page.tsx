"use client";
import { useEffect, useState, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { getFirebaseAuth, isFirebaseConfigured, getAuthHeader } from "@/lib/firebase";
import { signOut } from "firebase/auth";

function SettingsContent() {
  const router = useRouter();
  const sp = useSearchParams();
  const [tokens, setTokens] = useState<any>({});
  const [msg, setMsg] = useState("");
  const [clearing, setClearing] = useState(false);
  const [reembedding, setReembedding] = useState(false);
  const [importing, setImporting] = useState("");
  const [health, setHealth] = useState<any>(null);
  const [embedStatus, setEmbedStatus] = useState<any>(null);
  const [pending, setPending] = useState(0);
  const [reprocessing, setReprocessing] = useState(false);
  const [fbStatus, setFbStatus] = useState(false);
  const [user, setUser] = useState<any>(null);

  useEffect(() => {
    setFbStatus(isFirebaseConfigured());
    const auth = localStorage.getItem("mv_auth");
    if (auth) setUser(JSON.parse(auth));
    getAuthHeader().then(headers => {
      fetch("/api/profile", { headers }).then(r=>r.json()).then(d=>setTokens(d.connections||{}));
      // Real embedding coverage and reprocessing backlog, so the maintenance
      // actions below can say what they would actually do.
      fetch("/api/reembed", { headers }).then(r=>r.json()).then(setEmbedStatus).catch(()=>{});
      fetch("/api/documents/reprocess", { headers }).then(r=>r.json()).then(d=>setPending(d.pending||0)).catch(()=>{});
    });
    fetch("/api/health").then(r=>r.json()).then(setHealth).catch(()=>{});
    const connected = sp.get("connected");
    const error = sp.get("error");
    if (connected) { setMsg(`✅ ${connected} connected successfully!`); addNotification(`${connected} Connected`, `Your ${connected} account has been linked to MemoryVerse.`); }
    if (error) setMsg(`❌ Error: ${decodeURIComponent(error)}`);
  }, []);

  const addNotification = (title: string, body: string) => {
    const list = JSON.parse(localStorage.getItem("mv_notifications")||"[]");
    list.unshift({ id:`n${Date.now()}`, title, body, type:"system", at:new Date().toISOString(), read:false });
    localStorage.setItem("mv_notifications", JSON.stringify(list));
  };

  /**
   * Starts an OAuth connection.
   *
   * The authorize URL is requested with the user's ID token attached, because
   * the server signs the caller's uid into the OAuth `state` and the callback
   * uses it to store the resulting token against the right account. Navigating
   * straight to /api/auth/<p>, as this used to, sends no credentials at all —
   * so the server could not tell who was connecting.
   */
  const connect = async (p: string) => {
    setMsg(`⏳ Opening ${p}…`);
    try {
      const res = await fetch(`/api/auth/${p}`, { method: "POST", headers: await getAuthHeader() });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.url) {
        setMsg(`❌ ${d.error || `Could not start the ${p} connection.`}`);
        return;
      }
      window.location.href = d.url;
    } catch (e: any) {
      setMsg(`❌ ${e?.message || `Could not start the ${p} connection.`}`);
    }
  };

  /** Removes the stored credential for one provider from this account. */
  const disconnect = async (provider: string, label: string) => {
    try {
      const res = await fetch(`/api/connect/${provider}/disconnect`, {
        method: "POST",
        headers: await getAuthHeader(),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setMsg(`❌ ${d.error || `Could not disconnect ${label}.`}`); return; }
      setTokens((t: any) => { const next = { ...t }; delete next[provider]; return next; });
      setMsg(`✅ ${label} disconnected.`);
    } catch (e: any) {
      setMsg(`❌ ${e?.message || `Could not disconnect ${label}.`}`);
    }
  };

  /**
   * Runs a connector import.
   *
   * Drive, OneDrive and GitHub stream newline-delimited progress because they
   * download and analyze real file contents, which takes long enough that a
   * silent request looks broken. LinkedIn answers with plain JSON — its scope
   * returns three fields and there is nothing to stream.
   */
  const importFrom = async (ep: string, label: string) => {
    setMsg(`⏳ Importing from ${label}…`);
    setImporting(ep);
    try {
      const res = await fetch(`/api/connect/${ep}`, { method: "POST", headers: await getAuthHeader() });

      if (!res.headers.get("Content-Type")?.includes("ndjson")) {
        const d = await res.json().catch(() => ({}));
        if (!res.ok) {
          setMsg(res.status === 401 ? `❌ ${label} is not connected. Connect it above first.` : `❌ ${d.error || "Import failed."}`);
          return;
        }
        setMsg(`✅ ${d.message || `${label} imported.`}`);
        return;
      }

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let done = 0;
      let total = 0;
      let imported = 0;
      let skipped = 0;

      const handle = (evt: any) => {
        if (evt.type === "start") {
          total = evt.total ?? 0;
          skipped = evt.skipped?.length ?? 0;
          setMsg(`⏳ ${label}: processing ${total} item${total === 1 ? "" : "s"}…`);
        } else if (evt.type === "stage" && evt.stage === "completed") {
          done++;
          setMsg(`⏳ ${label}: ${done} of ${total} processed…`);
        } else if (evt.type === "complete") {
          imported = evt.count ?? done;
          skipped = evt.skipped?.length ?? skipped;
        } else if (evt.type === "fatal") {
          throw new Error(evt.error);
        }
      };

      while (true) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line) { try { handle(JSON.parse(line)); } catch { /* partial line */ } }
        }
      }

      setMsg(
        imported > 0
          ? `✅ Imported ${imported} item${imported === 1 ? "" : "s"} from ${label}${skipped ? ` (${skipped} skipped)` : ""}.`
          : `✅ ${label}: nothing new to import${skipped ? ` (${skipped} skipped)` : ""}.`,
      );
    } catch (e: any) {
      setMsg(`❌ ${label} import failed: ${e?.message || "unknown error"}`);
    } finally {
      setImporting("");
    }
  };

  const handleSignOut = async () => {
    const auth = getFirebaseAuth();
    if (auth) { try { await signOut(auth); } catch { } }
    localStorage.removeItem("mv_auth");
    router.replace("/auth");
  };

  const clearAll = async () => {
    if (!confirm("Delete ALL your documents, chat history, and profile? This cannot be undone.")) return;
    setClearing(true);
    const headers: any = {};
    if (isFirebaseConfigured()) {
      const authHeader = await getAuthHeader();
      Object.assign(headers, authHeader);
    }
    await fetch("/api/documents", { method:"DELETE", headers:{"Content-Type":"application/json",...headers}, body:JSON.stringify({id:"__ALL__"}) });
    await fetch("/api/chat", { method:"DELETE", headers });
    setClearing(false); setMsg("✅ All data cleared."); router.push("/home");
  };

  const reembedDocs = async () => {
    setReembedding(true);
    setMsg("🔄 Re-embedding documents...");
    try {
      const headers = await getAuthHeader();
      const res = await fetch("/api/reembed", { method: "POST", headers });
      const data = await res.json();
      if (data.ok) {
        setMsg(`✅ ${data.message}`);
      } else {
        setMsg(`❌ Error: ${data.error}`);
      }
    } catch (e: any) {
      setMsg(`❌ Re-embedding failed: ${e.message}`);
    } finally {
      setReembedding(false);
    }
  };

  /**
   * Reprocesses documents that have text but no structured knowledge — those
   * carried over from the previous version, and anything that failed after
   * extraction. Also runs the legacy migration on the way in.
   */
  const reprocessPending = async () => {
    setReprocessing(true);
    setMsg("⏳ Reprocessing documents…");
    try {
      const headers: any = { "Content-Type": "application/json", ...(await getAuthHeader()) };
      const res = await fetch("/api/documents/reprocess", { method: "POST", headers, body: "{}" });

      if (!res.headers.get("Content-Type")?.includes("ndjson")) {
        const d = await res.json().catch(() => ({}));
        setMsg(res.ok ? `✅ ${d.message || "Nothing needed reprocessing."}` : `❌ ${d.error || "Reprocessing failed."}`);
        return;
      }

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let succeeded = 0;
      let failed = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          try {
            const evt = JSON.parse(line);
            if (evt.type === "complete") { succeeded = evt.succeeded ?? 0; failed = evt.failed ?? 0; }
            else if (evt.type === "stage" && evt.stage === "completed") {
              setMsg(`⏳ Reprocessed ${++succeeded}…`);
            }
          } catch { /* partial line */ }
        }
      }

      setMsg(`✅ Reprocessed ${succeeded} document${succeeded===1?"":"s"}${failed?`, ${failed} failed`:""}.`);
      const headers2 = await getAuthHeader();
      fetch("/api/documents/reprocess", { headers: headers2 }).then(r=>r.json()).then(d=>setPending(d.pending||0)).catch(()=>{});
    } catch (e: any) {
      setMsg(`❌ Reprocessing failed: ${e?.message || "unknown error"}`);
    } finally {
      setReprocessing(false);
    }
  };

  const PROVIDERS = [
    { k:"github", ep:"github", l:"GitHub", e:"🐙", desc:"Import repositories, languages and READMEs as projects" },
    { k:"google", ep:"drive", l:"Google Drive", e:"🟢", desc:"Read and analyze your Drive documents" },
    // LinkedIn's public OAuth scope returns only name, email and picture —
    // stated here so the label does not promise an import it cannot perform.
    { k:"linkedin", ep:"linkedin", l:"LinkedIn", e:"💼", desc:"Name and email only (LinkedIn API limit)" },
    { k:"microsoft", ep:"onedrive", l:"OneDrive", e:"🔵", desc:"Read and analyze your OneDrive documents" },
  ];

  return (
    <div style={{minHeight:"100dvh",background:"#F5F5F7",paddingTop:56}}>
      <div style={{display:"flex",alignItems:"center",gap:12,padding:"0 20px 16px",background:"#fff",borderBottom:"1px solid #EAEAEA"}}>
        <button onClick={()=>router.back()} style={{background:"none",border:"none",cursor:"pointer",padding:4}}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#111" strokeWidth="2"><path d="m15 18-6-6 6-6"/></svg>
        </button>
        <h1 style={{fontSize:18,fontWeight:700,color:"#111",margin:0}}>Settings</h1>
      </div>

      <div style={{padding:"20px"}}>
        {msg && <div style={{background:msg.startsWith("✅")?"#F0FDF4":"#FEF2F2",border:`1px solid ${msg.startsWith("✅")?"#BBF7D0":"#FECACA"}`,borderRadius:16,padding:"12px 16px",marginBottom:16,fontSize:13,color:msg.startsWith("✅")?"#166534":"#DC2626"}}>{msg}</div>}

        {/* Profile card */}
        {user && (
          <div style={{background:"#fff",border:"1px solid #EAEAEA",borderRadius:20,padding:"16px 18px",marginBottom:24,display:"flex",alignItems:"center",gap:14}}>
            <div style={{width:44,height:44,borderRadius:22,background:"#111",display:"flex",alignItems:"center",justifyContent:"center",fontSize:18,color:"#fff",fontWeight:700}}>
              {user.name?.[0]?.toUpperCase()||"U"}
            </div>
            <div style={{flex:1}}>
              <p style={{fontWeight:700,color:"#111",margin:0,fontSize:14}}>{user.name}</p>
              <p style={{fontSize:12,color:"#9A9A9E",margin:0}}>{user.email}</p>
            </div>
            <button onClick={()=>router.push("/profile")} style={{background:"#F5F5F7",border:"1px solid #EAEAEA",borderRadius:12,padding:"6px 14px",fontSize:12,fontWeight:500,cursor:"pointer",color:"#111"}}>Edit</button>
          </div>
        )}

        {/* Firebase Status */}
        <p style={{fontSize:10,fontWeight:700,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,margin:"0 0 8px"}}>AI Configuration</p>
        <div style={{background:"#fff",border:"1px solid #EAEAEA",borderRadius:20,overflow:"hidden",marginBottom:24}}>
          {/* Live status from /api/health, which actually calls the provider —
              the previous version rendered a placeholder that read "Check .env"
              regardless of whether the key worked. */}
          {[
            { l:"Firebase Auth", v: fbStatus?"Connected":"Not configured", ok:fbStatus, icon:"🔐" },
            {
              l:"AI provider",
              v: health ? ({
                ok:"Connected", key_invalid:"Invalid key", rate_limited:"Rate limited",
                not_configured:"Not configured", network_error:"Unreachable",
              } as Record<string,string>)[health.cohere] ?? health.cohere : "Checking…",
              ok: health?.cohere === "ok",
              icon:"✦",
            },
            { l:"Embedding model", v: health?.cohere==="ok" ? "embed-english-v3.0 (1024-dim)" : "Local fallback", ok: health?.cohere==="ok", icon:"🧠" },
            { l:"Search chunks", v: embedStatus ? `${embedStatus.total - embedStatus.stale}/${embedStatus.total} current` : "Checking…", ok: !embedStatus?.stale, icon:"🔍" },
            { l:"Storage", v: fbStatus?"Firebase Storage":"Local temp directory", ok:true, icon:"💾" },
          ].map((r,i,arr)=>(
            <div key={r.l} style={{display:"flex",alignItems:"center",gap:14,padding:"14px 18px",borderBottom:i<arr.length-1?"1px solid #F5F5F7":"none"}}>
              <span style={{fontSize:18,width:22,textAlign:"center"}}>{r.icon}</span>
              <span style={{flex:1,fontSize:13,fontWeight:500,color:"#111"}}>{r.l}</span>
              <span style={{fontSize:11,fontWeight:600,padding:"4px 10px",borderRadius:999,background:r.ok?"#DCFCE7":"#FEF3C7",color:r.ok?"#166534":"#92400E"}}>{r.v}</span>
            </div>
          ))}
        </div>

        {/* Connected Accounts */}
        <p id="accounts" style={{fontSize:10,fontWeight:700,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,margin:"0 0 8px"}}>Connected Accounts</p>
        <div style={{background:"#fff",border:"1px solid #EAEAEA",borderRadius:20,overflow:"hidden",marginBottom:24}}>
          {PROVIDERS.map((p,i,arr)=>(
            <div key={p.k} style={{display:"flex",alignItems:"center",gap:14,padding:"14px 18px",borderBottom:i<arr.length-1?"1px solid #F5F5F7":"none"}}>
              <span style={{fontSize:20,width:22,textAlign:"center"}}>{p.e}</span>
              <div style={{flex:1,minWidth:0}}>
                <p style={{fontSize:13,fontWeight:600,color:"#111",margin:0}}>{p.l}</p>
                {/* The connected account is named, so the user can see *which*
                    account is linked rather than a bare tick. */}
                <p style={{fontSize:11,color:"#9A9A9E",margin:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                  {tokens[p.k]?.accountLabel ? `Connected as ${tokens[p.k].accountLabel}` : p.desc}
                </p>
              </div>
              {tokens[p.k] ? (
                <div style={{display:"flex",gap:6,flexShrink:0}}>
                  {tokens[p.k].expired
                    ? <span style={{fontSize:11,fontWeight:700,padding:"4px 10px",borderRadius:999,background:"#FEF3C7",color:"#92400E"}}>Expired</span>
                    : <span style={{fontSize:11,fontWeight:700,padding:"4px 10px",borderRadius:999,background:"#DCFCE7",color:"#166534"}}>✓</span>}
                  <button onClick={()=>importFrom(p.ep,p.l)} disabled={Boolean(importing)}
                    style={{fontSize:11,fontWeight:600,padding:"4px 10px",borderRadius:999,background:"#111",color:"#fff",border:"none",cursor:importing?"default":"pointer",opacity:importing?0.6:1}}>
                    {importing===p.ep ? "Importing…" : "Import"}
                  </button>
                  <button onClick={()=>disconnect(p.k,p.l)}
                    style={{fontSize:11,fontWeight:600,padding:"4px 10px",borderRadius:999,background:"#F5F5F7",color:"#DC2626",border:"1px solid #EAEAEA",cursor:"pointer"}}>
                    Disconnect
                  </button>
                </div>
              ) : (
                <button onClick={()=>connect(p.k)} style={{fontSize:11,fontWeight:600,padding:"6px 14px",borderRadius:999,background:"#F5F5F7",color:"#111",border:"1px solid #EAEAEA",cursor:"pointer",flexShrink:0}}>Connect</button>
              )}
            </div>
          ))}
        </div>

        {/* Preferences */}
        <p style={{fontSize:10,fontWeight:700,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,margin:"0 0 8px"}}>App</p>
        <div style={{background:"#fff",border:"1px solid #EAEAEA",borderRadius:20,overflow:"hidden",marginBottom:24}}>
          {[
            { l:"Notifications", e:"🔔", action:()=>router.push("/notifications") },
            { l:"Export My Data", e:"📤", action:async()=>{ const d=await fetch("/api/documents", { headers: await getAuthHeader() }).then(r=>r.json()); const a=document.createElement("a"); a.href=URL.createObjectURL(new Blob([JSON.stringify(d,null,2)],{type:"application/json"})); a.download="memoryverse_export.json"; a.click(); } },
            {
              l: reembedding
                ? "Re-embedding…"
                : embedStatus?.stale
                  ? `Re-embed ${embedStatus.stale} stale chunk${embedStatus.stale===1?"":"s"}`
                  : "Re-embed documents",
              e:"🔄", action:reembedDocs,
            },
            {
              l: reprocessing
                ? "Reprocessing…"
                : pending
                  ? `Reprocess ${pending} pending document${pending===1?"":"s"}`
                  : "Reprocess documents",
              e:"♻️", action:reprocessPending,
            },
          ].map((r,i,arr)=>(
            <div key={r.l} onClick={r.action} style={{display:"flex",alignItems:"center",gap:14,padding:"15px 18px",borderBottom:i<arr.length-1?"1px solid #F5F5F7":"none",cursor:"pointer"}}>
              <span style={{fontSize:18,width:22,textAlign:"center"}}>{r.e}</span>
              <span style={{flex:1,fontSize:13,fontWeight:500,color:"#111"}}>{r.l}</span>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#9A9A9E" strokeWidth="2"><path d="m9 18 6-6-6-6"/></svg>
            </div>
          ))}
        </div>

        {/* Account actions */}
        <p style={{fontSize:10,fontWeight:700,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,margin:"0 0 8px"}}>Account</p>
        <div style={{background:"#fff",border:"1px solid #EAEAEA",borderRadius:20,overflow:"hidden",marginBottom:24}}>
          <div onClick={handleSignOut} style={{display:"flex",alignItems:"center",gap:14,padding:"15px 18px",borderBottom:"1px solid #F5F5F7",cursor:"pointer"}}>
            <span style={{fontSize:18,width:22,textAlign:"center"}}>👋</span>
            <span style={{flex:1,fontSize:13,fontWeight:500,color:"#111"}}>Sign Out</span>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#9A9A9E" strokeWidth="2"><path d="m9 18 6-6-6-6"/></svg>
          </div>
          <div onClick={clearAll} style={{display:"flex",alignItems:"center",gap:14,padding:"15px 18px",cursor:"pointer"}}>
            <span style={{fontSize:18,width:22,textAlign:"center"}}>🗑️</span>
            <span style={{flex:1,fontSize:13,fontWeight:500,color:"#DC2626"}}>{clearing?"Clearing…":"Clear All Data"}</span>
            <span style={{fontSize:11,fontWeight:600,color:"#DC2626",padding:"4px 10px",borderRadius:999,background:"#FEF2F2",border:"1px solid #FECACA"}}>Delete all</span>
          </div>
        </div>

        <div style={{textAlign:"center",paddingBottom:4}}>
          <p style={{fontSize:11,color:"#9A9A9E",margin:0}}>MemoryVerse AI v2.0 · Wooble Hackathon &rsquo;26</p>
          <p style={{fontSize:10,color:"#C5C5C7",margin:"4px 0 0"}}>Cohere · embed-english-v3.0 · Cosine Vector Search · RAG · Firebase</p>
        </div>
      </div>
    </div>
  );
}

export default function Settings() {
  return (
    <Suspense fallback={<div style={{padding:20,textAlign:"center"}}>Loading settings...</div>}>
      <SettingsContent />
    </Suspense>
  );
}
