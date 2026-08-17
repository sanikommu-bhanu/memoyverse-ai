"use client";
import { useRef, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import { getAuthHeader } from "@/lib/firebase";

/**
 * The processing steps, in the order the server runs them. Each maps to a real
 * pipeline stage — the step list advances only when the server reports that
 * stage has been entered, rather than on a timer. The previous version
 * incremented every 700ms and could show "Finalizing" while text extraction
 * was still running, which meant the screen was telling the user something the
 * server had not done.
 */
const STEPS: { stage: string; label: string }[] = [
  { stage: "uploaded", label: "Scanning document…" },
  { stage: "extracting", label: "Extracting text (OCR)…" },
  { stage: "analyzing", label: "Identifying skills…" },
  { stage: "structuring", label: "Detecting entities…" },
  { stage: "embedding", label: "Generating embedding…" },
  { stage: "indexing", label: "Building knowledge graph…" },
  { stage: "completed", label: "Finalizing…" },
];

const STAGE_INDEX: Record<string, number> = Object.fromEntries(
  STEPS.map((s, i) => [s.stage, i]),
);

const SOURCES = [
  {k:"camera",l:"Camera",e:"📷"},
  {k:"gallery",l:"Gallery",e:"🖼️"},
  {k:"files",l:"Files",e:"📄"},
  {k:"drive",l:"Google Drive",e:"🟢"},
  {k:"onedrive",l:"OneDrive",e:"🔵"},
  {k:"github",l:"GitHub",e:"🐙"},
  {k:"linkedin",l:"LinkedIn",e:"💼"},
  {k:"notion",l:"Notion",e:"⬜"},
  {k:"link",l:"Link / URL",e:"🔗"},
];

interface Progress {
  prog: number;
  step: number;
  /** Populated for multi-file runs so the user knows where they are. */
  current?: number;
  total?: number;
  label?: string;
}

function ProcessingUI({ prog, step, current, total, label }: Progress) {
  const r = 68, c = 2 * Math.PI * r, off = c - (c * prog / 100);
  return (
    <div style={{minHeight:"100dvh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",background:"#fff",padding:"40px 32px"}}>
      <h2 style={{fontSize:20,fontWeight:700,textAlign:"center",marginBottom:6}}>
        {total && total > 1 ? `Processing ${total} Documents` : "Processing Your Document"}
      </h2>
      <p style={{fontSize:13,color:"#9A9A9E",textAlign:"center",marginBottom:40}}>
        {total && total > 1 && current ? `File ${current} of ${total} — ` : ""}
        {label || "Our AI is understanding your content"}
      </p>
      <svg width={160} height={160} style={{marginBottom:40}}>
        <circle cx={80} cy={80} r={r} fill="none" stroke="#F5F5F7" strokeWidth={10}/>
        <circle cx={80} cy={80} r={r} fill="none" stroke="#111" strokeWidth={10}
          strokeDasharray={c} strokeDashoffset={off} strokeLinecap="round"
          style={{transform:"rotate(-90deg)",transformOrigin:"50% 50%",transition:"stroke-dashoffset .4s ease"}}/>
        <text x="50%" y="50%" textAnchor="middle" dominantBaseline="central" fontSize={28} fontWeight={700} fill="#111">{prog}%</text>
      </svg>
      <div style={{width:"100%",maxWidth:320,display:"flex",flexDirection:"column",gap:14}}>
        {STEPS.map((s,i)=>(
          <div key={s.stage} style={{display:"flex",alignItems:"center",gap:12,opacity:i>step?.5:1,transition:"opacity .3s"}}>
            <div style={{width:22,height:22,borderRadius:"50%",background:i<step?"#16a34a":i===step?"#111":"#F5F5F7",border:i>=step&&i!==step?"1.5px solid #EAEAEA":"none",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,transition:"background .3s"}}>
              {i<step?<span style={{color:"#fff",fontSize:11,fontWeight:700}}>✓</span>:i===step?<div className="anim-spin" style={{width:10,height:10,border:"2px solid rgba(255,255,255,0.4)",borderTopColor:"#fff",borderRadius:"50%"}}/>:null}
            </div>
            <span style={{fontSize:13,fontWeight:i===step?600:400,color:i<=step?"#111":"#9A9A9E"}}>{s.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function Upload() {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  const [proc, setProc] = useState(false);
  const [progress, setProgress] = useState<Progress>({ prog: 0, step: 0 });
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const [urlOpen, setUrlOpen] = useState(false);
  const [urlValue, setUrlValue] = useState("");

  /**
   * Reads the server's newline-delimited JSON progress stream, invoking
   * `onEvent` for each event. NDJSON rather than SSE because these responses
   * carry one object per line with no need for event-type framing.
   */
  const readNdjson = async (res: Response, onEvent: (e: any) => void) => {
    const reader = res.body?.getReader();
    if (!reader) throw new Error("The server did not return a progress stream.");
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try { onEvent(JSON.parse(line)); } catch { /* partial or keep-alive line */ }
      }
    }
    if (buffer.trim()) {
      try { onEvent(JSON.parse(buffer.trim())); } catch { /* trailing fragment */ }
    }
  };

  /**
   * Follows a queued upload to completion.
   *
   * The files are already stored server-side by the time this runs, so nothing
   * here is load-bearing for durability — closing the tab loses the progress
   * display, not the work; the cron sweep finishes it. The drain call is what
   * starts processing immediately instead of waiting for that sweep, and it is
   * deliberately not awaited: it returns only when the whole batch is done,
   * while the poll below is what keeps the screen honest in the meantime.
   */
  const watchQueue = async (total: number) => {
    const headers = await getAuthHeader();

    fetch("/api/jobs/drain", { method: "POST", headers }).catch(() => {
      /* the cron sweep is the fallback; the poll reports the real state */
    });

    const started = Date.now();
    const TIMEOUT_MS = 15 * 60_000;
    let lastCompleted = 0;

    while (Date.now() - started < TIMEOUT_MS) {
      await new Promise((r) => setTimeout(r, 2000));

      const docs = await fetch("/api/documents", { headers: await getAuthHeader() })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (!docs?.documents) continue;

      // Only the documents from this upload — the newest `total` records.
      const recent = docs.documents.slice(0, total);
      const done = recent.filter((d: any) => d.stage === "completed");
      const failed = recent.filter((d: any) => d.stage === "failed");
      const active = recent.find((d: any) => d.stage !== "completed" && d.stage !== "failed");

      lastCompleted = done.length;
      setProgress({
        // Stage progress within the active document, added to the documents
        // already finished — the same arithmetic the streaming path used.
        prog: Math.round(((done.length + failed.length) / Math.max(total, 1)) * 100),
        step: STAGE_INDEX[active?.stage ?? "completed"] ?? 0,
        current: Math.min(done.length + failed.length + 1, total),
        total,
        label: active?.stageMessage || active?.stage || "Finishing up",
      });

      if (done.length + failed.length >= total) {
        setProc(false);
        if (!done.length) {
          setErr(failed[0]?.error || "None of the files could be processed.");
          return;
        }
        if (failed.length) {
          setNotice(`${done.length} of ${total} analyzed. ${failed.length} failed and will be retried.`);
        }
        router.push(done.length === 1 ? `/document/${done[0].id}` : "/journey");
        return;
      }
    }

    // Still running after the timeout. The work continues server-side, so the
    // honest thing is to say so rather than to report a failure.
    setProc(false);
    setNotice(
      lastCompleted > 0
        ? `${lastCompleted} of ${total} analyzed so far. The rest is still processing — check your library shortly.`
        : "Your files are stored and still processing. Check your library shortly.",
    );
  };

  const runUpload = async (files: File[]) => {
    setProc(true);
    setErr("");
    setNotice("");
    setProgress({ prog: 0, step: 0, total: files.length, current: 1 });

    try {
      const fd = new FormData();
      for (const f of files) fd.append("file", f);

      const headers = await getAuthHeader();
      const res = await fetch("/api/upload", { method: "POST", headers, body: fd });

      // Validation failures — and the queued fast path — answer with JSON
      // rather than a stream.
      if (!res.ok || !res.headers.get("Content-Type")?.includes("ndjson")) {
        const data = await res.json().catch(() => ({}));
        if (data.duplicate) {
          setProc(false);
          setNotice("You have already uploaded that file.");
          return;
        }
        if (res.ok && data.queued) {
          await watchQueue(data.documents?.length ?? files.length);
          return;
        }
        throw new Error(data.error || "Upload failed");
      }

      let total = files.length;
      let finished = 0;
      let firstDocId = "";
      let completedCount = 0;
      let failedCount = 0;
      const failures: string[] = [];

      await readNdjson(res, (evt) => {
        if (evt.type === "start") {
          total = evt.total ?? total;
          if (evt.rejected?.length) {
            failures.push(...evt.rejected.map((r: any) => `${r.fileName}: ${r.error}`));
          }
          if (evt.duplicates?.length) {
            failures.push(
              ...evt.duplicates.map((d: any) => `${d.fileName}: already in your knowledge base`),
            );
          }
          setProgress((p) => ({ ...p, total, current: 1 }));
        } else if (evt.type === "stage") {
          setProgress({
            prog: Math.round(((finished + evt.progress / 100) / total) * 100),
            step: STAGE_INDEX[evt.stage] ?? 0,
            current: Math.min(finished + 1, total),
            total,
            label: evt.message,
          });
          if (evt.stage === "completed") {
            finished++;
            completedCount++;
          }
        } else if (evt.type === "error") {
          finished++;
          failedCount++;
          failures.push(evt.error);
        } else if (evt.type === "complete") {
          firstDocId = evt.documents?.find((d: any) => d.stage === "completed")?.id
            ?? evt.documents?.[0]?.id
            ?? "";
          completedCount = evt.completed ?? completedCount;
          failedCount = evt.failed ?? failedCount;
        } else if (evt.type === "fatal") {
          throw new Error(evt.error);
        }
      });

      if (completedCount === 0) {
        // Every file failed — stay on this screen and say why rather than
        // navigating to a document that has nothing in it.
        setProc(false);
        setErr(failures[0] || "None of the files could be processed.");
        return;
      }

      setProgress((p) => ({ ...p, prog: 100, step: STEPS.length - 1 }));
      await new Promise((r) => setTimeout(r, 500));

      if (failedCount > 0) {
        setProc(false);
        setNotice(
          `${completedCount} document${completedCount === 1 ? "" : "s"} processed. ${failedCount} failed — retry from the document list.`,
        );
        return;
      }

      // A single upload opens straight into its document; a batch goes to the
      // library, since there is no one document to show.
      router.push(completedCount === 1 && firstDocId ? `/document/${firstDocId}` : "/journey");
    } catch (e: any) {
      setErr(e?.message || "Upload failed");
      setProc(false);
    }
  };

  const onFiles = (files: FileList | null) => {
    const list = files ? Array.from(files) : [];
    if (list.length) runUpload(list);
  };

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDrag(false);
    onFiles(e.dataTransfer.files);
  }, []);

  /**
   * Runs a connector import, which streams progress in the same NDJSON shape.
   *
   * `body` is used by the URL importer, which has to say *what* to import;
   * the OAuth connectors take their target from the stored connection.
   */
  const runConnector = async (endpoint: string, label: string, body?: unknown) => {
    setProc(true);
    setErr("");
    setNotice("");
    setProgress({ prog: 0, step: 0 });

    try {
      const headers = await getAuthHeader();
      const res = await fetch(endpoint, {
        method: "POST",
        headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

      if (!res.headers.get("Content-Type")?.includes("ndjson")) {
        const data = await res.json().catch(() => ({}));
        setProc(false);
        if (!res.ok) {
          // 401 means the provider is not connected yet — Settings is where
          // that is fixed. A URL import has no connection to fix, so its
          // errors (dead link, login wall) are shown in place instead.
          if (res.status === 401 && !body) {
            router.push("/settings");
            return;
          }
          setErr(data.error || `${label} import failed`);
          return;
        }
        setNotice(data.message || `${label}: nothing new to import.`);
        return;
      }

      let total = 1;
      let finished = 0;
      let imported = 0;

      await readNdjson(res, (evt) => {
        if (evt.type === "start") {
          total = evt.total ?? 1;
          setProgress({ prog: 0, step: 0, total, current: 1 });
        } else if (evt.type === "stage") {
          setProgress({
            prog: Math.round(((finished + evt.progress / 100) / total) * 100),
            step: STAGE_INDEX[evt.stage] ?? 0,
            current: Math.min(finished + 1, total),
            total,
            label: evt.message,
          });
          if (evt.stage === "completed") finished++;
        } else if (evt.type === "error") {
          finished++;
        } else if (evt.type === "complete") {
          imported = evt.count ?? 0;
        } else if (evt.type === "fatal") {
          throw new Error(evt.error);
        }
      });

      setProc(false);
      if (imported > 0) {
        router.push("/journey");
      } else {
        setNotice(`${label}: nothing new was imported.`);
      }
    } catch (e: any) {
      setProc(false);
      setErr(e?.message || `${label} import failed`);
    }
  };

  /** Imports a pasted link: a web page, a hosted PDF, or a GitHub repository. */
  const runUrlImport = async () => {
    const url = urlValue.trim();
    if (!url) { setErr("Enter a URL to import."); return; }
    setUrlOpen(false);
    await runConnector("/api/connect/url", "Link", { url });
    setUrlValue("");
  };

  const handleSource = async (k: string) => {
    if (k === "files" || k === "gallery") { fileRef.current?.click(); return; }
    if (k === "camera") { camRef.current?.click(); return; }
    if (k === "link") { setErr(""); setNotice(""); setUrlOpen(true); return; }
    if (k === "github") return runConnector("/api/connect/github", "GitHub");
    if (k === "drive") return runConnector("/api/connect/drive", "Google Drive");
    if (k === "onedrive") return runConnector("/api/connect/onedrive", "OneDrive");

    if (k === "linkedin") {
      setErr("");
      const res = await fetch("/api/connect/linkedin", { method: "POST", headers: await getAuthHeader() });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401) { router.push("/settings"); return; }
        setErr(data.error || "LinkedIn import failed");
        return;
      }
      setNotice(data.message || "LinkedIn profile imported.");
      return;
    }

    setNotice(`${k} is not connected. Add it in Settings to enable this source.`);
  };

  if (proc) return <ProcessingUI {...progress} />;

  return (
    <div style={{minHeight:"100dvh",background:"#fff",padding:"56px 20px 20px"}}>
      {/* Header */}
      <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:24}}>
        <button onClick={()=>router.back()} style={{background:"none",border:"none",cursor:"pointer",padding:4}}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#111" strokeWidth="2"><path d="m15 18-6-6 6-6"/></svg>
        </button>
        <div>
          <h1 style={{fontSize:22,fontWeight:700,color:"#111",margin:0}}>Upload Your Content</h1>
          <p style={{fontSize:12,color:"#9A9A9E",margin:0}}>Add documents from anywhere</p>
        </div>
      </div>

      {err && <div style={{background:"#FEF2F2",border:"1px solid #FECACA",borderRadius:16,padding:"12px 16px",marginBottom:16,fontSize:13,color:"#DC2626"}}>{err}</div>}
      {notice && <div style={{background:"#F0F9FF",border:"1px solid #BAE6FD",borderRadius:16,padding:"12px 16px",marginBottom:16,fontSize:13,color:"#0369A1"}}>{notice}</div>}

      {/* Hidden inputs */}
      <input ref={fileRef} type="file" hidden multiple accept=".pdf,.docx,.txt,.csv,.md,.json,.html,.png,.jpg,.jpeg,.webp" onChange={e=>onFiles(e.target.files)}/>
      <input ref={camRef} type="file" hidden accept="image/*" capture="environment" onChange={e=>onFiles(e.target.files)}/>

      {/* Drop zone */}
      <div onDragOver={e=>{e.preventDefault();setDrag(true);}} onDragLeave={()=>setDrag(false)} onDrop={onDrop}
        onClick={()=>fileRef.current?.click()}
        style={{border:`2px dashed ${drag?"#111":"#EAEAEA"}`,borderRadius:28,padding:"48px 24px",
          textAlign:"center",background:drag?"#F5F5F7":"#FAFAFA",cursor:"pointer",marginBottom:28,transition:"all .2s"}}>
        <div style={{fontSize:36,marginBottom:12}}>☁️</div>
        <p style={{fontWeight:600,color:"#111",marginBottom:4}}>Drag &amp; drop files here</p>
        <p style={{fontSize:13,color:"#9A9A9E"}}>or tap to browse — you can select several at once</p>
      </div>

      {/* Link / URL import */}
      {urlOpen && (
        <div style={{border:"1px solid #EAEAEA",borderRadius:20,padding:"16px 18px",marginBottom:20,background:"#fff"}}>
          <p style={{fontSize:13,fontWeight:600,color:"#111",margin:"0 0 4px"}}>Import from a link</p>
          <p style={{fontSize:11,color:"#9A9A9E",margin:"0 0 12px"}}>
            A web page, a hosted PDF or Word file, or a public GitHub repository.
          </p>
          <div style={{display:"flex",gap:8}}>
            <input
              autoFocus
              value={urlValue}
              onChange={e=>setUrlValue(e.target.value)}
              onKeyDown={e=>{ if (e.key==="Enter") runUrlImport(); if (e.key==="Escape") setUrlOpen(false); }}
              placeholder="https://github.com/you/project"
              style={{flex:1,minWidth:0,fontSize:13,padding:"10px 12px",borderRadius:12,border:"1px solid #EAEAEA",outline:"none",color:"#111"}}
            />
            <button onClick={runUrlImport}
              style={{fontSize:12,fontWeight:600,padding:"10px 16px",borderRadius:12,background:"#111",color:"#fff",border:"none",cursor:"pointer",flexShrink:0}}>
              Import
            </button>
            <button onClick={()=>{setUrlOpen(false);setUrlValue("");}}
              style={{fontSize:12,fontWeight:600,padding:"10px 12px",borderRadius:12,background:"#F5F5F7",color:"#111",border:"1px solid #EAEAEA",cursor:"pointer",flexShrink:0}}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Sources grid */}
      <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:12,marginBottom:24}}>
        {SOURCES.map(s => (
          <button key={s.k} onClick={()=>handleSource(s.k)}
            style={{background:"#F5F5F7",border:"1px solid #EAEAEA",borderRadius:20,padding:"16px 8px",
              display:"flex",flexDirection:"column",alignItems:"center",gap:8,cursor:"pointer",transition:"all .15s"}}>
            <span style={{fontSize:26}}>{s.e}</span>
            <span style={{fontSize:11,fontWeight:500,color:"#111"}}>{s.l}</span>
          </button>
        ))}
      </div>

      <p style={{textAlign:"center",fontSize:11,color:"#9A9A9E"}}>
        We support PDF, DOCX, TXT, MD, CSV, JSON, HTML, PNG and JPG. Max 50MB per file, 20 files at a time.
      </p>
    </div>
  );
}
