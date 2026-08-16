# MemoryVerse AI

**A personal professional knowledge system.** You give it your scattered documents — resumes, certificates, internship letters, project reports, GitHub repositories — and it extracts the facts inside them, deduplicates those facts across sources, connects them into a graph, and uses only that verified graph to answer questions and generate a resume and a portfolio.

The design constraint that shapes everything below: **nothing reaches the user that cannot be traced back to a document they uploaded.** Not a skill, not a date, not a job title, not a metric on a resume bullet.

---

## Contents

- [What problem this solves](#what-problem-this-solves)
- [System overview](#system-overview)
- [The knowledge model](#the-knowledge-model)
- [The ingestion pipeline](#the-ingestion-pipeline)
- [How fabrication is prevented](#how-fabrication-is-prevented)
- [Retrieval and generation](#retrieval-and-generation)
- [Data storage](#data-storage)
- [Getting started](#getting-started)
- [Environment variables](#environment-variables)
- [API reference](#api-reference)
- [Project layout](#project-layout)
- [Testing](#testing)
- [Deployment](#deployment)
- [Known limitations](#known-limitations)

---

## What problem this solves

A document store treats every file as an isolated blob. That is not useful, because the *same fact* appears in many files, written differently each time:

| Document | Says |
|---|---|
| `resume.pdf` | `Python` |
| `datacamp_certificate.pdf` | `Advanced Python Programming` |
| `project_report.pdf` | `Python development` |
| `internship_letter.pdf` | `Python, PostgreSQL, Docker` |

Four documents, one skill. Storing four unrelated strings makes every downstream feature wrong: the skill ranking counts four weak signals instead of one strong one, the graph shows four disconnected nodes, and the resume lists "Python" four times.

MemoryVerse resolves all four to **one** `skill` entity with **four provenance records**, so the system can answer *"how do I know this?"* with the actual sentence from each file.

```mermaid
flowchart LR
    subgraph Sources
        A["resume.pdf<br/>'Python'"]
        B["certificate.pdf<br/>'Advanced Python Programming'"]
        C["report.pdf<br/>'Python development'"]
    end

    A --> N[Normalize]
    B --> N
    C --> N

    N --> E["Entity: skill/python<br/>aliases: 3<br/>sources: 3"]

    E --> R[Resume]
    E --> P[Portfolio]
    E --> Q[Chat answers]
    E --> G[Knowledge graph]

    style E fill:#2563EB,color:#fff
```

---

## System overview

```mermaid
flowchart TD
    subgraph INGEST["1 · Ingestion"]
        U1[File upload]
        U2[GitHub]
        U3[Google Drive]
        U4[OneDrive]
    end

    U1 --> AD[Source adapter]
    U2 --> AD
    U3 --> AD
    U4 --> AD

    AD --> TX["Text extraction<br/>pdf-parse · mammoth · OCR"]

    subgraph UNDERSTAND["2 · Understanding"]
        TX --> EX["AI extraction<br/>strict schema + retry"]
        EX --> GR{"Evidence<br/>grounded?"}
        GR -->|no| DROP[Discard item]
        GR -->|yes| NM["Normalize<br/>canonical keys"]
        NM --> MG["Merge into graph<br/>dedupe · provenance · conflicts"]
    end

    subgraph STORE["3 · Storage"]
        MG --> ENT[(entities)]
        MG --> REL[(relations)]
        TX --> CH["Chunk + embed"]
        CH --> CHK[(chunks)]
        AD --> DOC[(documents)]
    end

    subgraph SERVE["4 · Retrieval and generation"]
        ENT --> KP[Knowledge profile]
        REL --> KP
        CHK --> KP
        DOC --> KP

        KP --> RES[Resume + PDF]
        KP --> POR[Portfolio HTML]
        KP --> CHT[RAG chat]
        KP --> INS[Career insights]
        KP --> GPH[Knowledge graph]
        KP --> TML[Timeline]
        KP --> SRC[Search]
    end

    style GR fill:#F59E0B,color:#000
    style DROP fill:#DC2626,color:#fff
    style MG fill:#2563EB,color:#fff
```

Every feature in **Serve** reads the same knowledge profile. There is exactly one builder for it (`lib/knowledge/profile.ts`), so no feature can drift onto its own private copy of the user's data.

---

## The knowledge model

Three persisted shapes, all scoped to one authenticated user.

```mermaid
erDiagram
    DOCUMENT ||--o{ CHUNK : "split into"
    DOCUMENT ||--o{ PROVENANCE : "evidences"
    ENTITY ||--o{ PROVENANCE : "backed by"
    RELATION ||--o{ PROVENANCE : "backed by"
    ENTITY ||--o{ RELATION : "from"
    ENTITY ||--o{ RELATION : "to"

    DOCUMENT {
        string id
        string kind
        string rawText
        string stage
        json flags
        int attempts
    }
    ENTITY {
        string id
        string type
        string subtype
        string name
        string canonicalKey
        array aliases
        json attributes
        array conflicts
    }
    RELATION {
        string id
        string fromId
        string toId
        string type
        int weight
    }
    PROVENANCE {
        string docId
        string docTitle
        string section
        string quote
        int confidence
        string extractedAt
    }
    CHUNK {
        string id
        string docId
        string text
        array embedding
        string section
    }
```

### Entity types

| Type | Subtypes | Example |
|---|---|---|
| `skill` | `technical`, `soft` | Python, Communication |
| `technology` | — | TensorFlow, PostgreSQL |
| `organization` | `company`, `university`, `issuer`, `nonprofit` | Nexora Technologies |
| `project` | — | Crop Disease Detector |
| `experience` | `work`, `internship`, `freelance`, `volunteer` | Software Engineering Intern |
| `education` | — | B.E. Computer Science |
| `certification` | — | Advanced Python Programming |
| `achievement` | — | Winner, Smart India Hackathon |
| `role` | — | Software Engineering Intern |
| `link` | `github`, `linkedin`, `portfolio`, `credential` | github.com/priyan |

### Relation types

```mermaid
flowchart LR
    PRJ[project] -->|USES_TECHNOLOGY| TCH[technology]
    PRJ -->|DEMONSTRATES_SKILL| SKL[skill]
    PRJ -->|PART_OF| ORG[organization]
    PRJ -->|HAS_LINK| LNK[link]

    EXP[experience] -->|WORKED_AT| ORG
    EXP -->|HAS_ROLE| ROL[role]
    EXP -->|USES_TECHNOLOGY| TCH
    EXP -->|DEMONSTRATES_SKILL| SKL

    CRT[certification] -->|ISSUED_BY| ORG
    CRT -->|VALIDATES_SKILL| SKL
    CRT -->|DEMONSTRATES_SKILL| SKL

    EDU[education] -->|STUDIED_AT| ORG
    ACH[achievement] -->|AWARDED_BY| ORG
```

A certificate does not become a "Certificate" blob. It becomes a `certification` entity, an `organization` for its issuer, a `skill` for what it validates, and the edges connecting them — each carrying the certificate's verbatim text as provenance.

---

## The ingestion pipeline

One implementation for every source (`lib/knowledge/pipeline.ts`).

```mermaid
stateDiagram-v2
    [*] --> uploaded
    uploaded --> extracting
    extracting --> analyzing
    analyzing --> structuring
    structuring --> embedding
    embedding --> indexing
    indexing --> completed
    completed --> [*]

    extracting --> failed: no readable text
    analyzing --> failed
    structuring --> failed
    embedding --> failed
    indexing --> failed

    failed --> analyzing: retry from stored text
```

Two properties matter most:

**Honesty.** The document's `stage` is written to the database *before* each stage runs, and only advances once that stage actually succeeded. The upload screen reads this field, so reporting completion early would be lying to the user about their own data. The progress ring is driven by server events over NDJSON — not a timer.

**Recoverability.** A failure at any stage keeps everything earned so far, tracked in `flags`:

| Flag | Meaning if `true` |
|---|---|
| `textExtracted` | Text is stored; retry costs no OCR |
| `structured` | Entities and relations are saved |
| `embedded` | Vectors were generated |
| `indexed` | Chunks are searchable |

A document whose embedding failed keeps its extracted entities. Retrying resumes from analysis using stored text rather than re-OCR'ing a scanned certificate.

### Bulk uploads

`ingestMany` runs with bounded concurrency (default 2, because the AI and embedding providers are rate-limited) and **per-document failure isolation** — one corrupt PDF in a batch of twenty does not take the other nineteen down.

---

## How fabrication is prevented

This is the core of the system. Four independent gates:

```mermaid
flowchart TD
    M["AI output"] --> G1{"1 · Schema<br/>zod strict"}
    G1 -->|invalid| RT["Retry with<br/>errors fed back"]
    RT --> M
    G1 -->|valid| G2{"2 · Evidence<br/>quote in document?"}
    G2 -->|no| D1["Item discarded"]
    G2 -->|yes| G3{"3 · Claim check<br/>numbers + names in source?"}
    G3 -->|no| D2["Fall back to<br/>document's own wording"]
    G3 -->|yes| G4{"4 · Output validation<br/>placeholders? undefined?"}
    G4 -->|fails| D3["Download blocked<br/>with reason"]
    G4 -->|passes| OK["Delivered"]

    style D1 fill:#DC2626,color:#fff
    style D2 fill:#F59E0B,color:#000
    style D3 fill:#DC2626,color:#fff
    style OK fill:#059669,color:#fff
```

**1 · Strict schema.** Model output is untrusted input. It is parsed against a zod schema (`lib/knowledge/schema.ts`); malformed responses are rejected and retried up to 3 times with the validation errors fed back — never coerced into shape and saved. Unparseable dates are rejected rather than guessed, because an invented date on a resume is a factual error.

**2 · Evidence verification.** Every extracted item must carry a verbatim quote from the document. `evidenceScore` then *independently re-checks* that the quote really occurs in the source text, tolerating the whitespace and ligature damage real PDF extraction produces. An instruction the model can silently ignore is not a safeguard.

**3 · Claim checking.** When the AI rewrites resume bullets or portfolio copy, `verifyClaim` policies *additions*: every number and every proper noun in the rewritten line must appear in that entry's source text. Rewording is fine; a percentage that has no origin in the user's documents is not. Rejected lines fall back to the document's own wording, so the output is still complete — just truthful.

**4 · Output validation.** Before a PDF is served, the content is scanned for `undefined`, `NaN`, `[object Object]`, and template placeholders like `Your Name` or `email@example.com`, and the rendered file is verified to be a real PDF with a sane page count. A resume containing "undefined" renders to a perfectly valid PDF, and the user finds out it was wrong after an employer has read it.

**When there is no evidence, the model is never called.** If retrieval finds nothing relevant, the answer is generated deterministically. That is the exact situation where a language model is most likely to invent, so it is not given the opportunity.

---

## Retrieval and generation

Retrieval is not "find similar text". Three signals combine:

```mermaid
flowchart TD
    Q["'Where did I demonstrate TensorFlow?'"]

    Q --> S1["1 · Entity matching<br/>query terms → canonical entities"]
    Q --> S3["3 · Vector search<br/>cosine over chunk embeddings"]

    S1 --> S2["2 · Graph expansion<br/>one hop out"]

    S1 --> EV["Evidence bundle"]
    S2 --> EV
    S3 --> EV

    EV --> PR["Grounded prompt<br/>facts + source documents"]
    PR --> AN["Answer with citations"]
    AN --> VF{"Verify against<br/>evidence"}
    VF -->|passes| OUT["Delivered"]
    VF -->|fails| COR["Correction appended<br/>naming the unsupported term"]

    style EV fill:#2563EB,color:#fff
    style COR fill:#F59E0B,color:#000
```

Graph expansion is deliberately **one hop**. Two hops would drag in every other technology those projects touch and bury the answer in loosely-related material.

### Resume generation

The model never writes the resume. It receives a fact sheet and returns JSON containing only rewritten bullet text and a summary; section structure, employers, dates, credential IDs and links are rendered deterministically from the knowledge base.

Selection is editorial — a knowledge base with 60 skills and 12 projects has to become one or two pages, ranked by recency, then corroboration, then completeness.

### PDF rendering

Real PDFs via **PDFKit** — a page tree with embedded fonts, text objects and link annotations. Selectable and machine-readable, which is what makes the output usable by the applicant tracking systems these resumes target.

> This replaced a headless-Chromium print pipeline. The bundled Chromium binary is Linux-only, so PDF export silently fell through to serving raw HTML on Windows and macOS during local development; and print-to-PDF gave no control over page breaks, so entries were routinely cut in half across a page boundary. Laying the document out directly removes both failure modes.

Four templates — `ATS`, `Modern`, `Professional`, `Minimal` — with A4 sizing, real margins, orphan control that keeps a heading with its content, and clickable links.

---

## Data storage

```
users/{uid}
  ├── profile                    (user-stated fields)
  ├── documents/{docId}          source artifacts + processing state
  ├── entities/{entityId}        canonical facts + provenance + conflicts
  ├── relations/{relationId}     typed edges + provenance
  ├── chunks/{chunkId}           text + embedding + section
  ├── chat/{messageId}
  └── notifications/{id}
```

Firestore when Firebase Admin is configured; a single JSON file under the OS temp directory otherwise, so the app runs locally with no cloud credentials.

**Isolation rule.** When Firebase *is* configured but a Firestore call fails, the code does **not** fall back to the local file. That file is a single shared bucket with no per-user scoping, so degrading into it on error would mix users' data together. Errors propagate and the API returns a real failure.

**Index exemptions.** `firestore.indexes.json` disables automatic indexing on `rawText`, `chunks.text`, `chunks.embedding` and the provenance arrays. Firestore auto-indexes every string and array field and caps an index entry at 7.5 KiB — a 40,000-character `rawText` or a 1024-float embedding would exceed that and Firestore would reject the write.

**Deletion cascades.** Removing a document also removes its chunks and its provenance from every entity and relation, deleting any left with no remaining source. Keeping an unsourced skill would leave a claim on the user's resume that no document supports.

---

## Getting started

```bash
npm install
cp .env.example .env     # then fill in the values you need
npm run dev              # http://localhost:3000
```

**Nothing is required to start.** With no keys at all the app runs end to end: documents are stored in a local JSON file, extraction uses the deterministic rule-based path, and embeddings use a local fallback. Adding `COHERE_API_KEY` upgrades extraction quality; adding Firebase enables multi-user persistence.

| Capability | Without keys | With keys |
|---|---|---|
| Upload, extract text, OCR | ✅ | ✅ |
| Entity extraction | Rule-based vocabulary match | AI, full narrative fields |
| Search | Keyword + local vectors | Cohere semantic vectors |
| Chat | Evidence summary | Grounded generated answers |
| Resume / portfolio | Document's own wording | AI-polished, fact-checked |
| Multi-user | Single local bucket | Firestore, isolated per user |

### Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Development server |
| `npm run build` | Production build |
| `npm start` | Serve the production build |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | ESLint |
| `npm test` | Vitest suite |

---

## Environment variables

### AI provider

| Variable | Required | Notes |
|---|---|---|
| `COHERE_API_KEY` | No | Without it, the deterministic extractor runs |
| `COHERE_EMBED_INTERVAL_MS` | No | Default `12000` — matches trial limit of 5 embed calls/min. Lower it on a paid key |
| `COHERE_CHAT_INTERVAL_MS` | No | Default `3000` — trial limit of 20 chat calls/min |

Optional local fallback via Ollama: `OLLAMA_BASE_URL`, `OLLAMA_EMBED_MODEL`, `OLLAMA_GEN_MODEL`.

### Firebase

Client: `NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`, `NEXT_PUBLIC_FIREBASE_PROJECT_ID`, `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET`, `NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID`, `NEXT_PUBLIC_FIREBASE_APP_ID`.

Admin (server): `FIREBASE_ADMIN_PROJECT_ID`, `FIREBASE_ADMIN_CLIENT_EMAIL`, `FIREBASE_ADMIN_PRIVATE_KEY`.

> `FIREBASE_ADMIN_PRIVATE_KEY` is a PEM block. Paste it with `\n` escapes and surrounding quotes; `lib/firebaseAdmin.ts` normalizes both forms.

### OAuth connectors

All optional — a provider without credentials shows as **disconnected** in Settings rather than pretending to work.

| Provider | Variables | Scope granted |
|---|---|---|
| GitHub | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | `read:user public_repo` |
| Google Drive | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `drive.readonly` |
| LinkedIn | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | `openid profile email` |
| OneDrive | `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT_ID` | `Files.Read User.Read` |

Set `NEXT_PUBLIC_APP_URL` so OAuth redirect URIs resolve correctly. Each provider's callback is `{APP_URL}/api/auth/{provider}/callback`.

---

## API reference

All routes require a Firebase ID token in `Authorization: Bearer <token>` when Firebase is configured. Without it they resolve to a single local user. Auth failures return **401** and never fall back to the shared bucket.

### Knowledge

| Method | Route | Description |
|---|---|---|
| `POST` | `/api/upload` | Upload 1–20 files. **Streams NDJSON** pipeline progress |
| `GET` | `/api/documents` | List documents with derived category and entities |
| `DELETE` | `/api/documents` | Delete one document (cascades) or `{"id":"__ALL__"}` |
| `GET` | `/api/documents/[id]` | One document with its entities and evidence quotes |
| `GET` | `/api/documents/reprocess` | Count of documents awaiting reprocessing |
| `POST` | `/api/documents/reprocess` | Retry failed/migrated documents. **Streams NDJSON** |
| `GET` | `/api/knowledge` | Structured profile. `?view=graph`, `?view=timeline`, `?entity=<id>` |
| `GET` | `/api/search?q=&cat=` | Hybrid search — entities, chunks and matched excerpts |

### Generation

| Method | Route | Description |
|---|---|---|
| `POST` | `/api/resume` | Markdown resume + validation + AI rejection report |
| `POST` | `/api/resume/pdf` | Validated PDF. **422** if content fails validation |
| `GET` | `/api/portfolio` | Rendered HTML. Accepts `?token=` for sharing, `?sections=` |
| `POST` | `/api/portfolio` | Build and report counts without returning the page |
| `POST` | `/api/chat` | RAG answer over **SSE** — sources, then deltas, then done |
| `GET` | `/api/insights` | Readiness with per-component explanations, role match, gaps |

### Connectors and maintenance

| Method | Route | Description |
|---|---|---|
| `POST` | `/api/connect/github` | Repos + languages + README. **Streams NDJSON** |
| `POST` | `/api/connect/drive` | Downloads and analyzes real file contents. **Streams NDJSON** |
| `POST` | `/api/connect/onedrive` | Downloads and analyzes real file contents. **Streams NDJSON** |
| `POST` | `/api/connect/linkedin` | Name and email only — see limitations |
| `GET`/`POST` | `/api/reembed` | Re-embed chunks stranded in the local vector space |
| `GET` | `/api/health` | Live provider status — actually calls Cohere |

### Streaming formats

`/api/upload`, `/api/documents/reprocess` and the connectors emit **newline-delimited JSON**:

```jsonc
{"type":"start","total":3}
{"type":"stage","docId":"doc_1","stage":"analyzing","message":"Analyzing with AI","progress":45}
{"type":"error","docId":"doc_2","stage":"extracting","error":"No readable text..."}
{"type":"complete","completed":2,"failed":1,"documents":[…]}
```

`/api/chat` uses **server-sent events**: `sources` → repeated `delta` → `done`.

---

## Project layout

```
lib/knowledge/          The knowledge system
  types.ts              Entity, Relation, Provenance, document state
  schema.ts             Zod schemas + evidence grounding
  extract.ts            AI extraction with retry, deterministic fallback
  normalize.ts          Canonical keys, alias tables, fuzzy matching
  merge.ts              GraphBuilder — dedupe, provenance, conflicts
  apply.ts              Extraction → entities and relations
  chunking.ts           Section-aware splitting
  pipeline.ts           Stage orchestration, bulk, recovery
  lock.ts               Per-user serialization of read-modify-write
  store.ts              Firestore / local persistence
  query.ts              Entity matching, graph expansion, vectors
  profile.ts            The single knowledge-profile builder
  present.ts            Client shapes
  migrate.ts            Carry-over from the previous model

lib/resume/             data.ts · generate.ts · validate.ts
lib/portfolio/          content.ts · render.ts
lib/pdf/                markdown.ts · render.ts
lib/connectors/         github.ts · files.ts
lib/                    cohere.ts · rag.ts · insights.ts · extract.ts · authGuard.ts
app/api/                29 route handlers
app/                    15 pages
tests/                  5 suites
```

---

## Testing

```bash
npm test
```

125 tests across 5 suites, run against the **real pipeline and real store** — no mocked extraction, no stubbed persistence. With no AI key configured the deterministic extractor runs, which is what makes the assertions stable.

| Suite | Covers |
|---|---|
| `normalize.test.ts` | Canonicalization, dedup boundaries, date parsing |
| `extraction.test.ts` | Schema rejection, evidence grounding, classification |
| `pipeline.test.ts` | Stage order, provenance, conflicts, cascade, bulk isolation, recovery |
| `outputs.test.ts` | Fabrication rejection, resume, portfolio, insights |
| `pdf.test.ts` | Markdown parsing, real PDF output, pagination, validation |

Cases worth knowing are covered explicitly: `React` never merges into `React Native`, `Java` never into `JavaScript`, `C`/`C++`/`C#` stay distinct, an invented metric is rejected, deleting a document removes the entities it was the only evidence for, and a corrupt file in a batch does not stop the batch.

---

## Deployment

Works on any Node host; Vercel is the intended target.

1. Set the environment variables above in your host's dashboard.
2. Set `NEXT_PUBLIC_APP_URL` to the deployed origin and register each OAuth callback with its provider.
3. Deploy Firestore config: `firebase deploy --only firestore:rules,firestore:indexes`.

**Function timeouts.** Ingestion routes declare `maxDuration = 300`; resume generation `120`; PDF `60`. Serverless plans with a lower ceiling will cut long imports short — the streaming design means partial progress is already persisted, and unfinished documents are retryable.

**Native packages.** `pdfkit`, `sharp`, `canvas`, `pdfjs-dist`, `tesseract.js`, `pdf-parse`, `mammoth` and `firebase-admin` are declared in `serverComponentsExternalPackages`. PDFKit in particular reads its standard-14 font metric files from its own package directory at runtime; bundling it breaks those paths and PDF generation fails **only in production**.

---

## Known limitations

Stated plainly, because a system built on provenance should be honest about its own.

**LinkedIn imports a name and an email — nothing more.** LinkedIn's public OAuth product grants `openid profile email`. There is no access to positions, education or skills without membership of their partner programme. The Settings label says so rather than promising an import it cannot perform. To bring in LinkedIn experience, export the profile as PDF and upload it.

**Cross-instance concurrency.** Merging a document is a read-modify-write across the whole entity set. `lib/knowledge/lock.ts` serializes this per user *in process*, which covers every case the app creates — bulk uploads, imports and reprocessing all run in one request. Two separate requests for the same user landing on two server instances simultaneously would still race; closing that fully needs a Firestore transaction spanning the entity collection.

**Trial-key throughput.** Cohere trial keys allow 5 embed calls/min. Chunk embedding is batched into a single call per document to stay under it, but a 20-file bulk upload will still be paced by the throttle queue.

**Scanned-document quality.** OCR runs through Tesseract with sharp preprocessing. Low-resolution scans yield poor text, and the evidence rule then correctly rejects extractions it cannot ground — a failure that is visible rather than silent, but a failure.

**Insights role catalogue is reference data.** The role rubrics in `lib/insights.ts` are a fixed catalogue, and gap analysis is measured against them. The user's side of that comparison — every skill, project and credential — comes entirely from their own documents.

---

## License

Private project.
