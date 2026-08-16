"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { getAuthHeader } from "@/lib/firebase";

/**
 * The knowledge graph.
 *
 * Nodes and edges come from the server's entity and relation collections —
 * this page lays them out, it does not decide what is related to what. The
 * previous version recomputed relationships in the browser by counting which
 * skill strings co-occurred inside the same document, which meant the graph
 * showed a different structure than search and the resume were using.
 */

/** Colour per entity type, shared with the legend below. */
const TYPE_COLOR: Record<string, string> = {
  skill: "#2563EB",
  technology: "#0891B2",
  project: "#7C3AED",
  experience: "#EA580C",
  education: "#059669",
  certification: "#F59E0B",
  achievement: "#DB2777",
  organization: "#059669",
  role: "#6B7280",
  link: "#94A3B8",
  person: "#111111",
};

const TYPE_LABEL: Record<string, string> = {
  skill: "Skills",
  technology: "Technologies",
  project: "Projects",
  experience: "Experience",
  education: "Education",
  certification: "Certifications",
  achievement: "Achievements",
  organization: "Organizations",
};

/** Human-readable edge labels, used in the detail panel. */
const RELATION_LABEL: Record<string, string> = {
  USES_TECHNOLOGY: "uses",
  DEMONSTRATES_SKILL: "demonstrates",
  ISSUED_BY: "issued by",
  VALIDATES_SKILL: "validates",
  WORKED_AT: "worked at",
  STUDIED_AT: "studied at",
  HAS_ROLE: "role",
  PART_OF: "part of",
  AWARDED_BY: "awarded by",
  HAS_LINK: "link",
};

interface Node {
  id: string; label: string; type: string; subtype?: string; weight: number;
  x: number; y: number; r: number;
}
interface Edge { from: string; to: string; type: string; weight: number }

/**
 * Force-directed layout.
 *
 * Run to a fixed iteration count rather than animated: the graph is static once
 * drawn, and a settled layout avoids nodes drifting under the user's finger on
 * a touch screen. Connected entities attract, all entities repel, and a weak
 * pull toward the centre keeps disconnected nodes on screen.
 */
function layout(
  rawNodes: { id: string; label: string; type: string; subtype?: string; weight: number }[],
  edges: Edge[],
  width: number,
  height: number,
): Node[] {
  const cx = width / 2, cy = height / 2;
  const n = rawNodes.length;
  if (!n) return [];

  // Seeded on a ring so the layout is deterministic across reloads.
  const nodes: Node[] = rawNodes.map((node, i) => {
    const angle = (i / n) * Math.PI * 2;
    const radius = Math.min(width, height) * 0.34;
    return {
      ...node,
      x: cx + radius * Math.cos(angle),
      y: cy + radius * Math.sin(angle),
      r: Math.min(30, 13 + node.weight * 3.5),
    };
  });

  const index = new Map(nodes.map((node, i) => [node.id, i]));
  const links = edges
    .map((e) => ({ a: index.get(e.from), b: index.get(e.to), w: e.weight }))
    .filter((l): l is { a: number; b: number; w: number } => l.a !== undefined && l.b !== undefined);

  const ITERATIONS = 260;
  const idealLength = Math.max(46, Math.min(width, height) / Math.sqrt(n) * 1.1);

  for (let step = 0; step < ITERATIONS; step++) {
    const cooling = 1 - step / ITERATIONS;
    const fx = new Array(n).fill(0);
    const fy = new Array(n).fill(0);

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = nodes[i].x - nodes[j].x;
        let dy = nodes[i].y - nodes[j].y;
        let dist = Math.hypot(dx, dy);
        if (dist < 0.01) {
          // Perfectly coincident nodes have no direction to separate along;
          // nudge them deterministically rather than with a random jitter.
          dx = (i - j) * 0.1;
          dy = 0.1;
          dist = Math.hypot(dx, dy);
        }
        const repel = (idealLength * idealLength) / dist;
        fx[i] += (dx / dist) * repel; fy[i] += (dy / dist) * repel;
        fx[j] -= (dx / dist) * repel; fy[j] -= (dy / dist) * repel;
      }
    }

    for (const link of links) {
      const dx = nodes[link.a].x - nodes[link.b].x;
      const dy = nodes[link.a].y - nodes[link.b].y;
      const dist = Math.max(0.01, Math.hypot(dx, dy));
      const attract = ((dist * dist) / idealLength) * Math.min(1.6, 0.7 + link.w * 0.3);
      fx[link.a] -= (dx / dist) * attract; fy[link.a] -= (dy / dist) * attract;
      fx[link.b] += (dx / dist) * attract; fy[link.b] += (dy / dist) * attract;
    }

    for (let i = 0; i < n; i++) {
      fx[i] += (cx - nodes[i].x) * 0.035;
      fy[i] += (cy - nodes[i].y) * 0.035;

      const speed = Math.hypot(fx[i], fy[i]);
      const maxStep = 14 * cooling;
      const scale = speed > maxStep ? maxStep / speed : 1;
      nodes[i].x += fx[i] * scale * 0.16;
      nodes[i].y += fy[i] * scale * 0.16;

      const pad = nodes[i].r + 6;
      nodes[i].x = Math.max(pad, Math.min(width - pad, nodes[i].x));
      nodes[i].y = Math.max(pad, Math.min(height - pad, nodes[i].y));
    }
  }

  return nodes;
}

export default function Graph() {
  const router = useRouter();
  const [nodes, setNodes] = useState<Node[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [W, setW] = useState(390);
  const H = 460;

  useEffect(() => {
    const width = Math.min(window.innerWidth, 430);
    setW(width);

    getAuthHeader().then(async (headers) => {
      try {
        const res = await fetch("/api/knowledge?view=graph", { headers });
        const data = await res.json();
        const rawNodes = data.nodes ?? [];
        const rawEdges: Edge[] = data.edges ?? [];
        setEdges(rawEdges);
        setNodes(layout(rawNodes, rawEdges, width, H));
      } finally {
        setLoading(false);
      }
    });
  }, []);

  /** Loads one entity's evidence chain when a node is tapped. */
  const openNode = async (id: string) => {
    if (selected === id) { setSelected(null); setDetail(null); return; }
    setSelected(id);
    setDetail(null);
    const headers = await getAuthHeader();
    const res = await fetch(`/api/knowledge?entity=${encodeURIComponent(id)}`, { headers });
    if (res.ok) setDetail(await res.json());
  };

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const connectedIds = selected
    ? new Set(edges.filter((e) => e.from === selected || e.to === selected)
        .flatMap((e) => [e.from, e.to]))
    : null;

  const presentTypes = [...new Set(nodes.map((n) => n.type))].filter((t) => TYPE_LABEL[t]);

  return (
    <div style={{minHeight:"100dvh",background:"#fff",paddingTop:56}}>
      <div style={{padding:"0 20px 16px"}}>
        <h1 style={{fontSize:22,fontWeight:800,color:"#111",margin:0}}>Knowledge Graph</h1>
        <p style={{fontSize:12,color:"#9A9A9E",margin:"4px 0 0"}}>
          {nodes.length ? `${nodes.length} entities · ${edges.length} connections` : "AI connects your achievements"}
        </p>
      </div>

      {loading ? (
        <div style={{display:"flex",justifyContent:"center",padding:"80px 0"}}>
          <div className="anim-spin" style={{width:32,height:32,border:"3px solid #EAEAEA",borderTopColor:"#111",borderRadius:"50%"}}/>
        </div>
      ) : nodes.length === 0 ? (
        <div style={{textAlign:"center",padding:"80px 32px"}}>
          <div style={{fontSize:48,marginBottom:16}}>⬡</div>
          <p style={{fontWeight:600,color:"#111",marginBottom:8}}>No connections yet</p>
          <p style={{fontSize:13,color:"#9A9A9E",marginBottom:24}}>Upload documents to generate your knowledge graph</p>
          <button onClick={()=>router.push("/upload")} className="btn btn-primary" style={{fontSize:13}}>Upload Now</button>
        </div>
      ) : (
        <>
          <svg width={W} height={H} style={{display:"block"}} role="img" aria-label="Knowledge graph">
            {edges.map((e, i) => {
              const f = nodeById.get(e.from), t = nodeById.get(e.to);
              if (!f || !t) return null;
              const active = selected && (e.from === selected || e.to === selected);
              return (
                <line key={i} x1={f.x} y1={f.y} x2={t.x} y2={t.y}
                  stroke={active ? "#A78BFA" : "#EAEAEA"}
                  strokeWidth={active ? 2 : Math.min(2.5, 0.8 + e.weight * 0.4)}
                  opacity={selected && !active ? 0.25 : 1}/>
              );
            })}
            {nodes.map((n) => {
              const dim = Boolean(selected && connectedIds && !connectedIds.has(n.id));
              const isSelected = selected === n.id;
              return (
                <g key={n.id} style={{cursor:"pointer"}} onClick={()=>openNode(n.id)}
                  opacity={dim ? 0.28 : 1}>
                  <circle cx={n.x} cy={n.y} r={n.r + (isSelected ? 4 : 0)}
                    fill={TYPE_COLOR[n.type] ?? "#6B7280"}
                    stroke={isSelected ? "#111" : "none"} strokeWidth={2}
                    style={{transition:"r .2s"}}/>
                  <text x={n.x} y={n.y} textAnchor="middle" dominantBaseline="central"
                    fontSize={Math.max(7, Math.min(10, n.r / 2.6))} fontWeight="600" fill="#fff"
                    style={{pointerEvents:"none",userSelect:"none"}}>
                    {n.label.length > 12 ? n.label.slice(0, 12) + "…" : n.label}
                  </text>
                </g>
              );
            })}
          </svg>

          {/* Detail panel — the evidence behind the selected entity */}
          {selected && (
            <div className="card" style={{margin:"0 20px 16px",padding:16}}>
              {!detail ? (
                <p style={{fontSize:12,color:"#9A9A9E",margin:0}}>Loading evidence…</p>
              ) : (
                <>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:12}}>
                    <div>
                      <p style={{fontSize:15,fontWeight:700,color:"#111",margin:0}}>{detail.entity.name}</p>
                      <p style={{fontSize:11,color:"#9A9A9E",margin:"2px 0 0",textTransform:"capitalize"}}>
                        {detail.entity.subtype ? `${detail.entity.subtype} ` : ""}{detail.entity.type}
                      </p>
                    </div>
                    <button onClick={()=>{setSelected(null);setDetail(null);}}
                      style={{background:"none",border:"none",cursor:"pointer",color:"#9A9A9E",fontSize:16,padding:0}}>✕</button>
                  </div>

                  {detail.entity.evidence?.length > 0 && (
                    <div style={{marginTop:12}}>
                      <p style={{fontSize:10,fontWeight:700,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,margin:"0 0 6px"}}>
                        Evidence ({detail.entity.evidence.length})
                      </p>
                      {detail.entity.evidence.slice(0,4).map((ev:any,i:number)=>(
                        <div key={i} onClick={()=>router.push(`/document/${ev.docId}`)}
                          style={{padding:"8px 0",borderTop:i?"1px solid #F5F5F7":"none",cursor:"pointer"}}>
                          <div style={{fontSize:12,fontWeight:600,color:"#111"}}>📄 {ev.docTitle}</div>
                          {ev.quote && (
                            <div style={{fontSize:11,color:"#6B6B6F",marginTop:3,fontStyle:"italic",lineHeight:1.45}}>
                              “{ev.quote.slice(0,180)}{ev.quote.length>180?"…":""}”
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {detail.connected?.length > 0 && (
                    <div style={{marginTop:12}}>
                      <p style={{fontSize:10,fontWeight:700,color:"#9A9A9E",textTransform:"uppercase",letterSpacing:.5,margin:"0 0 6px"}}>
                        Connected
                      </p>
                      <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
                        {detail.connected.slice(0,10).map((c:any,i:number)=>(
                          <span key={i} className="tag" style={{fontSize:10}}
                            onClick={()=>openNode(c.entity.id)}>
                            {RELATION_LABEL[c.relation] ?? c.relation.toLowerCase()} · {c.entity.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}

      {/* Bottom controls */}
      <div style={{display:"flex",gap:10,padding:"0 20px",alignItems:"center"}}>
        <button onClick={()=>router.push("/journey")} style={{flex:1,height:44,background:"#111",color:"#fff",border:"none",borderRadius:999,fontSize:13,fontWeight:600,cursor:"pointer"}}>
          Explore Timeline
        </button>
        <button onClick={()=>router.push("/chat")} style={{width:44,height:44,background:"#F5F5F7",border:"1px solid #EAEAEA",borderRadius:22,display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",fontSize:18}}>
          💬
        </button>
        <button onClick={()=>router.push("/insights")} style={{width:44,height:44,background:"#F5F5F7",border:"1px solid #EAEAEA",borderRadius:22,display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",fontSize:18}}>
          📊
        </button>
      </div>

      {/* Legend — only the entity types actually present */}
      <div style={{display:"flex",gap:16,padding:"16px 20px",flexWrap:"wrap"}}>
        {presentTypes.map(t=>(
          <div key={t} style={{display:"flex",alignItems:"center",gap:6}}>
            <div style={{width:10,height:10,borderRadius:"50%",background:TYPE_COLOR[t]}}/>
            <span style={{fontSize:11,color:"#9A9A9E"}}>{TYPE_LABEL[t]}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
