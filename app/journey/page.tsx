"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { getAuthHeader } from "@/lib/firebase";

/**
 * The career timeline.
 *
 * Built from dated *entities* — roles, degrees, certifications, projects — not
 * from documents. A single resume upload produces one document but many dated
 * events, and the previous version showed it as one timeline entry dated by
 * whichever year the analyzer picked. Entities also carry their real date
 * ranges, so a two-year internship spans two years instead of collapsing to a
 * point.
 *
 * Documents that produced no dated entity are listed separately rather than
 * being given an invented position on the timeline.
 */

type Filter = "All" | "Experience" | "Projects" | "Certifications" | "Education" | "Achievements";

const FILTERS: Filter[] = ["All", "Experience", "Projects", "Certifications", "Education", "Achievements"];

/** Entity type → the filter it belongs under. */
const TYPE_FILTER: Record<string, Filter> = {
  experience: "Experience",
  project: "Projects",
  certification: "Certifications",
  education: "Education",
  achievement: "Achievements",
};

const ICONS: Record<string, string> = {
  experience: "💼",
  project: "🚀",
  certification: "🏅",
  education: "🎓",
  achievement: "🏆",
};

const COLORS: Record<string, string> = {
  experience: "#7C3AED",
  project: "#2563EB",
  certification: "#F59E0B",
  education: "#059669",
  achievement: "#EA580C",
};

interface Entry {
  id: string;
  entityId: string;
  type: string;
  subtype?: string;
  title: string;
  subtitle?: string;
  dateLabel: string;
  year: string;
  sources: { docId: string; docTitle: string }[];
}

export default function Journey() {
  const router = useRouter();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [undated, setUndated] = useState<Entry[]>([]);
  const [pending, setPending] = useState<any[]>([]);
  const [filter, setFilter] = useState<Filter>("All");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    getAuthHeader().then(async (headers) => {
      try {
        const [timelineRes, docsRes] = await Promise.all([
          fetch("/api/knowledge?view=timeline", { headers }),
          fetch("/api/documents", { headers }),
        ]);
        const payload = await timelineRes.json();
        setEntries(payload.timeline ?? []);
        // Entities the extractor found that carry no date. The server decides
        // this per entity — working it out here from documents absent off the
        // timeline used to hide every undated item that shared a document with
        // a dated one.
        setUndated(payload.undated ?? []);

        // Documents still in flight (or failed) have produced no entity yet, so
        // neither list above can account for them.
        const docs = (await docsRes.json()).docs ?? [];
        setPending(docs.filter((d: any) => d.stage !== "completed"));
      } finally {
        setLoading(false);
      }
    });
  }, []);

  const matches = (e: Entry) => filter === "All" || TYPE_FILTER[e.type] === filter;
  const shown = entries.filter(matches);
  const shownUndated = undated.filter(matches);

  /** Groups entries by year so the timeline reads as a chronology. */
  const byYear = shown.reduce<Record<string, Entry[]>>((acc, entry) => {
    const key = entry.year || "Undated";
    (acc[key] ??= []).push(entry);
    return acc;
  }, {});
  const years = Object.keys(byYear).sort((a, b) => Number(b) - Number(a));

  return (
    <div style={{minHeight:"100dvh",background:"#fff",paddingTop:56}}>
      {/* Header */}
      <div style={{padding:"0 20px 0",marginBottom:4}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
          <div>
            <h1 style={{fontSize:22,fontWeight:800,color:"#111",margin:0}}>My Journey</h1>
            <p style={{fontSize:12,color:"#9A9A9E",margin:"4px 0 0"}}>
              {entries.length ? `${entries.length} dated milestone${entries.length===1?"":"s"}` : "Visual timeline of your growth"}
            </p>
          </div>
          <button onClick={()=>router.push("/upload")} style={{background:"#111",color:"#fff",border:"none",padding:"8px 16px",borderRadius:999,fontSize:12,fontWeight:600,cursor:"pointer"}}>+ Upload</button>
        </div>
      </div>

      {/* Filters */}
      <div style={{display:"flex",gap:8,overflowX:"auto",padding:"16px 20px",borderBottom:"1px solid #EAEAEA"}}>
        {FILTERS.map(f=>(
          <button key={f} onClick={()=>setFilter(f)} className={`chip${filter===f?" active":""}`} style={{flexShrink:0,fontSize:12}}>
            {f}
          </button>
        ))}
      </div>

      <div style={{padding:"24px 20px"}}>
        {loading ? (
          <div style={{display:"flex",flexDirection:"column",gap:10}}>
            {[1,2,3].map(i=><div key={i} className="shimmer-box" style={{height:76,borderRadius:18}}/>)}
          </div>
        ) : shown.length===0 && shownUndated.length===0 ? (
          <div style={{textAlign:"center",padding:"64px 24px"}}>
            <div style={{fontSize:48,marginBottom:16}}>📅</div>
            <p style={{fontWeight:600,color:"#111",marginBottom:8}}>
              {entries.length ? `Nothing under ${filter}` : "No entries yet"}
            </p>
            <p style={{fontSize:13,color:"#9A9A9E",marginBottom:24}}>
              {entries.length
                ? "Try a different filter, or upload a document covering this area."
                : "Upload documents to build your journey timeline"}
            </p>
            <button onClick={()=>router.push("/upload")} className="btn btn-primary" style={{fontSize:13}}>Upload Now</button>
          </div>
        ) : (
          <div style={{position:"relative"}}>
            <div style={{position:"absolute",left:19,top:20,bottom:20,width:2,background:"#EAEAEA"}}/>
            <div style={{display:"flex",flexDirection:"column",gap:0}}>
              {years.map((year) => (
                <div key={year}>
                  <div style={{display:"flex",alignItems:"center",gap:16,marginBottom:12}}>
                    <div style={{width:40,display:"flex",justifyContent:"center",zIndex:1}}>
                      <span style={{background:"#fff",fontSize:11,fontWeight:800,color:"#9A9A9E",padding:"2px 0"}}>{year}</span>
                    </div>
                  </div>
                  {byYear[year].map((entry, i) => (
                    <div key={entry.id + i} className="anim-up" style={{display:"flex",gap:16,paddingBottom:24,animationDelay:`${i*50}ms`}}>
                      <div style={{width:40,height:40,background:COLORS[entry.type]||"#111",borderRadius:"50%",display:"flex",alignItems:"center",justifyContent:"center",fontSize:18,zIndex:1,flexShrink:0,border:"3px solid #fff",boxShadow:"0 2px 12px rgba(0,0,0,0.15)"}}>
                        {ICONS[entry.type]||"📌"}
                      </div>
                      <div className="card" style={{flex:1,padding:16}}>
                        <div style={{fontSize:11,fontWeight:700,color:"#9A9A9E",marginBottom:4}}>{entry.dateLabel}</div>
                        <div style={{fontSize:15,fontWeight:700,color:"#111",marginBottom:4,lineHeight:1.3}}>{entry.title}</div>
                        {entry.subtitle && (
                          <div style={{fontSize:12,color:"#6B6B6F",marginBottom:6}}>{entry.subtitle}</div>
                        )}
                        {entry.sources.length>0 && (
                          <div style={{display:"flex",flexWrap:"wrap",gap:6,marginTop:8}}>
                            {entry.sources.slice(0,3).map(s=>(
                              <span key={s.docId} className="tag" style={{fontSize:10,cursor:"pointer"}}
                                onClick={()=>router.push(`/document/${s.docId}`)}>
                                📄 {s.docTitle.length>22?s.docTitle.slice(0,22)+"…":s.docTitle}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Entities the documents proved but never dated. Real knowledge with one
            field missing — shown rather than dropped, and never given a fake date. */}
        {!loading && shownUndated.length > 0 && (
          <div style={{marginTop:16}}>
            <p style={{fontSize:11,fontWeight:700,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,marginBottom:12}}>
              Other Professional Experience ({shownUndated.length})
            </p>
            <p style={{fontSize:12,color:"#9A9A9E",marginBottom:12,lineHeight:1.5}}>
              Your documents evidence these, but did not state a date — so they have no place on a timeline. They count everywhere else.
            </p>
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              {shownUndated.map((entry, i)=>(
                <div key={entry.id+i} className="card anim-up" style={{padding:16,display:"flex",gap:12,animationDelay:`${i*40}ms`}}>
                  <div style={{width:40,height:40,background:COLORS[entry.type]||"#111",borderRadius:"50%",display:"flex",alignItems:"center",justifyContent:"center",fontSize:18,flexShrink:0}}>
                    {ICONS[entry.type]||"📌"}
                  </div>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontSize:15,fontWeight:700,color:"#111",marginBottom:4,lineHeight:1.3}}>{entry.title}</div>
                    {entry.subtitle && (
                      <div style={{fontSize:12,color:"#6B6B6F",marginBottom:6}}>{entry.subtitle}</div>
                    )}
                    {entry.sources.length>0 && (
                      <div style={{display:"flex",flexWrap:"wrap",gap:6,marginTop:8}}>
                        {entry.sources.slice(0,3).map(s=>(
                          <span key={s.docId} className="tag" style={{fontSize:10,cursor:"pointer"}}
                            onClick={()=>router.push(`/document/${s.docId}`)}>
                            📄 {s.docTitle.length>22?s.docTitle.slice(0,22)+"…":s.docTitle}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Documents that have not finished processing have produced no entity yet,
            so neither list above can account for them. */}
        {!loading && filter === "All" && pending.length > 0 && (
          <div style={{marginTop:24}}>
            <p style={{fontSize:11,fontWeight:700,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,marginBottom:12}}>
              Still processing ({pending.length})
            </p>
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              {pending.slice(0,10).map((d:any)=>(
                <div key={d.id} className="card" onClick={()=>router.push(`/document/${d.id}`)}
                  style={{padding:12,cursor:"pointer",display:"flex",alignItems:"center",gap:10}}>
                  <span style={{fontSize:18}}>{d.stage==="failed"?"⚠️":"⏳"}</span>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontSize:13,fontWeight:600,color:"#111",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{d.title}</div>
                    <div style={{fontSize:11,color:"#9A9A9E"}}>{d.stageMessage||d.stage}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
