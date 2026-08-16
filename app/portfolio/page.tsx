"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { getAuthHeader } from "@/lib/firebase";

/**
 * The portfolio builder.
 *
 * "Generate" calls the server and reports what was actually produced. The
 * previous implementation waited 1200ms on a timer and then declared the
 * portfolio ready — nothing was generated, and the section toggles below had no
 * effect on anything. Both are wired to the real endpoint now.
 */

const SECTIONS = ["About Me", "Projects", "Skills", "Certifications", "Experience", "Contact"];

interface BuildResult {
  counts: Record<string, number>;
  sourceDocumentCount: number;
  hasAbout: boolean;
  ai: { used: boolean; rejected: number; error?: string };
}

export default function Portfolio() {
  const router = useRouter();
  const [selected, setSelected] = useState<string[]>(SECTIONS);
  const [building, setBuilding] = useState(false);
  const [result, setResult] = useState<BuildResult | null>(null);
  const [error, setError] = useState("");
  const [profile, setProfile] = useState<any>(null);
  const [projects, setProjects] = useState<any[]>([]);

  useEffect(() => {
    getAuthHeader().then(async (headers) => {
      const [profileRes, knowledgeRes] = await Promise.all([
        fetch("/api/profile", { headers }),
        fetch("/api/knowledge", { headers }),
      ]);
      setProfile((await profileRes.json()).profile);
      const knowledge = await knowledgeRes.json();
      setProjects((knowledge.projects ?? []).slice(0, 4));
    });
  }, []);

  const toggle = (s: string) =>
    setSelected((c) => (c.includes(s) ? c.filter((x) => x !== s) : [...c, s]));

  const build = async () => {
    setBuilding(true);
    setError("");
    setResult(null);
    try {
      const headers: any = { "Content-Type": "application/json", ...(await getAuthHeader()) };
      const res = await fetch("/api/portfolio", {
        method: "POST",
        headers,
        body: JSON.stringify({ sections: selected }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Portfolio generation failed");
      setResult(data);
    } catch (e: any) {
      setError(e?.message || "Portfolio generation failed");
    } finally {
      setBuilding(false);
    }
  };

  /** Opens or downloads the page with the same section selection used to build. */
  const portfolioUrl = async () => {
    const h = await getAuthHeader();
    const token = h.Authorization ? h.Authorization.split(" ")[1] : "";
    const params = new URLSearchParams();
    if (token) params.set("token", token);
    params.set("sections", selected.join(","));
    return `/api/portfolio?${params}`;
  };

  const preview = async () => window.open(await portfolioUrl(), "_blank");

  const download = async () => {
    const headers = await getAuthHeader();
    const params = new URLSearchParams({ sections: selected.join(",") });
    const html = await fetch(`/api/portfolio?${params}`, { headers }).then((r) => r.text());
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    a.download = `${(profile?.name || "portfolio").toLowerCase().replace(/\s+/g, "-")}.html`;
    a.click();
  };

  const totalItems = result
    ? Object.values(result.counts).reduce((a, b) => a + b, 0)
    : 0;

  return (
    <div style={{minHeight:"100dvh",background:"#fff",paddingTop:56}}>
      <div style={{display:"flex",alignItems:"center",gap:12,padding:"0 20px 20px",borderBottom:"1px solid #EAEAEA"}}>
        <button onClick={()=>router.back()} style={{background:"none",border:"none",cursor:"pointer",padding:4}}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#111" strokeWidth="2"><path d="m15 18-6-6 6-6"/></svg>
        </button>
        <div>
          <h1 style={{fontSize:18,fontWeight:700,color:"#111",margin:0}}>AI Portfolio Generator</h1>
          <p style={{fontSize:12,color:"#9A9A9E",margin:0}}>Build your portfolio in minutes</p>
        </div>
        {result && (
          <button onClick={preview} style={{marginLeft:"auto",background:"#F5F5F7",border:"1px solid #EAEAEA",borderRadius:12,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer",color:"#111"}}>
            Preview →
          </button>
        )}
      </div>

      <div style={{padding:"20px"}}>
        {/* Header card — the user's own details, not a stock photo */}
        <div style={{
          position:"relative",borderRadius:24,overflow:"hidden",marginBottom:20,padding:"28px 20px",
          background:"linear-gradient(135deg,#0f172a,#312e81)",
        }}>
          <p style={{color:"#fff",fontWeight:700,fontSize:19,margin:0}}>{profile?.name || "Your Name"}</p>
          <p style={{color:"rgba(255,255,255,.72)",fontSize:12,margin:"4px 0 0"}}>
            {profile?.title || "Add a title in Profile, or upload a resume"}
          </p>
          {profile?.location && (
            <p style={{color:"rgba(255,255,255,.55)",fontSize:11,margin:"6px 0 0"}}>{profile.location}</p>
          )}
        </div>

        {/* Projects preview — from the knowledge base */}
        {projects.length > 0 && (
          <div style={{marginBottom:20}}>
            <p style={{fontSize:11,fontWeight:700,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,marginBottom:10}}>
              Projects ({projects.length})
            </p>
            <div style={{display:"flex",gap:10,overflowX:"auto",paddingBottom:4}}>
              {projects.map((p:any)=>(
                <div key={p.id} style={{minWidth:150,flexShrink:0,borderRadius:16,border:"1px solid #EAEAEA",padding:12,background:"#F5F5F7"}}>
                  <p style={{fontSize:12,fontWeight:600,color:"#111",margin:0,lineHeight:1.35}}>{p.name}</p>
                  <p style={{fontSize:10,color:"#9A9A9E",margin:"4px 0 0"}}>
                    {p.evidenceCount} source{p.evidenceCount===1?"":"s"}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Section toggles */}
        <p style={{fontSize:11,fontWeight:700,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,marginBottom:12}}>Select Sections</p>
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:24}}>
          {SECTIONS.map(s=>(
            <button key={s} onClick={()=>toggle(s)}
              style={{display:"flex",alignItems:"center",gap:10,padding:"13px 14px",borderRadius:16,border:`1.5px solid ${selected.includes(s)?"#111":"#EAEAEA"}`,background:selected.includes(s)?"rgba(17,17,17,0.04)":"#fff",cursor:"pointer",textAlign:"left",transition:"all .15s"}}>
              <div style={{width:20,height:20,borderRadius:6,border:`2px solid ${selected.includes(s)?"#111":"#EAEAEA"}`,background:selected.includes(s)?"#111":"#fff",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,transition:"all .15s"}}>
                {selected.includes(s)&&<svg width="10" height="10" viewBox="0 0 10 10"><path d="M1.5 5 3.8 7.5 8.5 2.5" stroke="white" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none"/></svg>}
              </div>
              <span style={{fontSize:13,fontWeight:500,color:"#111"}}>{s}</span>
            </button>
          ))}
        </div>

        {error && (
          <div style={{background:"#FEF2F2",border:"1px solid #FECACA",borderRadius:20,padding:16,marginBottom:16,fontSize:13,color:"#DC2626",lineHeight:1.5}}>
            {error}
          </div>
        )}

        {!result ? (
          <button onClick={build} disabled={building} className="btn btn-primary btn-full" style={{fontSize:15}}>
            {building ? (
              <span style={{display:"flex",alignItems:"center",gap:10}}>
                <div className="anim-spin" style={{width:18,height:18,border:"2px solid rgba(255,255,255,.3)",borderTopColor:"#fff",borderRadius:"50%"}}/>
                Building Portfolio…
              </span>
            ) : "✦ Generate Portfolio"}
          </button>
        ) : (
          <div className="anim-up" style={{display:"flex",flexDirection:"column",gap:10}}>
            <div style={{background:"#F0FDF4",border:"1px solid #BBF7D0",borderRadius:20,padding:16,display:"flex",gap:12,alignItems:"flex-start"}}>
              <span style={{fontSize:24}}>✅</span>
              <div>
                <p style={{fontWeight:700,color:"#166534",margin:0}}>Portfolio Ready</p>
                <p style={{fontSize:12,color:"#15803D",margin:"2px 0 0",lineHeight:1.5}}>
                  {totalItems} item{totalItems===1?"":"s"} from {result.sourceDocumentCount} verified document{result.sourceDocumentCount===1?"":"s"}.
                  {result.ai.used
                    ? ` AI wrote the descriptions${result.ai.rejected ? `; ${result.ai.rejected} line${result.ai.rejected===1?"":"s"} rejected as unsupported and replaced with your own wording` : ""}.`
                    : " Descriptions use your documents' own wording."}
                </p>
              </div>
            </div>

            {/* What was actually included */}
            <div className="card" style={{padding:14}}>
              <p style={{fontSize:10,fontWeight:700,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,margin:"0 0 8px"}}>Included</p>
              <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
                {Object.entries(result.counts)
                  .filter(([,n])=>n>0)
                  .map(([k,n])=>(
                    <span key={k} className="tag" style={{fontSize:10,textTransform:"capitalize"}}>{k}: {n}</span>
                  ))}
              </div>
            </div>

            <div style={{display:"flex",gap:10}}>
              <button onClick={preview} className="btn btn-primary" style={{flex:1,height:48,fontSize:13}}>Preview →</button>
              <button onClick={download} className="btn btn-secondary" style={{flex:1,height:48,fontSize:13}}>Download HTML</button>
            </div>
            <button onClick={build} style={{background:"none",border:"none",color:"#9A9A9E",fontSize:12,cursor:"pointer",padding:8}}>
              Regenerate with current sections
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
