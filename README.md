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

### Upload does not wait for analysis

Analysis is one model call measured at 7–26 seconds, and several times that before the extraction model was changed (see *Known limitations*). It still dominates every upload and still varies several-fold run to run, so making the user watch it is the single biggest source of perceived slowness — upload stores the bytes and answers immediately:

```
POST /api/upload
  validate → hash → dedupe → store bytes in Firebase Storage
  → create document record (stage: uploaded, queuedAt set)
  → RETURN                                    ← fast, no model call

client POSTs /api/jobs/drain          ← starts processing now
Vercel cron GETs /api/jobs/drain      ← every 5 min, catches orphaned work
  → claim a document (atomic, leased)
  → download original → extract → analyze → embed → index → completed
  → release lease
```

**The document is the job.** There is no separate queue collection, because two records describing the same work eventually disagree — a job row saying "pending" beside a document saying "completed" is a bug with no correct resolution. The queue is three fields on the document: `queuedAt`, `leaseUntil`, `nextAttemptAt`.

**Why leases rather than an in-memory queue.** On serverless a function may be frozen the moment its response is written, so "respond, then keep working" is unreliable and an in-memory queue does not survive at all. Claiming is a Firestore transaction, so concurrent workers produce exactly one winner. A worker killed mid-flight leaves an *expiring* lease rather than a stuck document — once it lapses the work is claimable again, making crash recovery automatic.

**Retries resume, they do not restart.** A failed attempt keeps every stage that already succeeded and backs off 15s → 60s → 240s. After three attempts the document is left failed with its error visible rather than retried forever.

**Honest fallback.** Background processing needs the original bytes, which means Firebase Storage — a later invocation cannot read this request's temp file. Without Storage configured, upload processes synchronously in-request and streams NDJSON as before, rather than queueing work that nothing could ever pick up.

`CRON_SECRET` authorizes the sweep; Vercel Cron sends it as `Authorization: Bearer <secret>`. Without it the `GET` simply reports the caller's own queue, which is what the upload screen polls.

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

Firestore when Firebase Admin is configured; a JSON file under the OS temp directory otherwise, so the app runs locally with no cloud credentials. OAuth credentials live alongside the rest at `users/{uid}/connections/{provider}` and are never returned to the browser — Settings receives connection state and an account label only.

**Isolation is structural in both backends.** Firestore scopes every collection under `users/{uid}/…`; the local file holds one bucket per uid. Neither backend has a path from one user's id to another user's record. Two rules protect that:

- When Firebase *is* configured but a Firestore call fails, the code does **not** fall back to the local file. Errors propagate and the API returns a real failure.
- When Firebase is configured but the Admin SDK fails to *initialise*, `firestoreActive()` throws rather than quietly selecting the local backend. Returning `false` there would route real authenticated users into local storage — the one path by which a shared bucket could ever have held more than one user.

The local backend was previously a single unkeyed bucket: every `uid` argument was accepted and ignored, so two users in local mode saw each other's documents, entities and chunks in full, and one user's "delete everything" wiped the other's. `tests/pipeline.test.ts` covers both directions of the isolation and the scoped wipe.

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

**Observation harnesses** (`harness/`) run the real pipeline against the real model. They are excluded from `npm test` deliberately — a suite that spends API quota on every run stops being run — and write artifacts to `harness/out/`.

| Command | Purpose |
|---|---|
| `npx vitest run --config harness/vitest.harness.config.ts` | Ingest fixtures → generate a resume → render all four PDF templates |
| `npx vitest run --config harness/vitest.profile.config.ts` | Per-stage timing breakdown, plus portfolio/graph/insights/isolation |
| `npx vitest run --config harness/vitest.profile.config.ts harness/journey.harness.ts` | Ingests the fixtures and reports, per entity, whether it reached the Journey and why not |
| `npx vitest run --config harness/vitest.profile.config.ts harness/rag.harness.ts` | Asks real questions of two seeded users; prints each answer, its sources and its grounding verdict, and fails on cross-user leakage |
| `npx vitest run --config harness/vitest.bench.config.ts` | Times the real extraction prompt on each candidate Cohere model and validates each result against the schema |
| `npx vitest run --config harness/vitest.profile.config.ts harness/url.harness.ts` | Live URL fetches (GitHub API, HTML, redirects, 404) and the SSRF guard |
| `node harness/inspect-pdf.js` | Parse generated PDFs back out and report page count, extractable text and layout defects |
| `npx vitest run --config harness/vitest.firestore.config.ts` | The Firestore claim transaction under real concurrency. **Writes to the configured project** under `txn-harness`, and deletes it in a `finally` |
| `node harness/cleanup-firestore.js [--delete]` | Report or remove harness test uids from Firestore |

Verified against a live project: 5 concurrent workers racing for 1 document produce exactly 1 winner; 9 workers across 3 documents claim each exactly once; an expired lease is reclaimed rather than stranding the work.

The profile and outputs harnesses **refuse to run when Firebase Admin is configured**, and their config blanks the credentials. They seed and wipe synthetic uids, so pointing them at a live project writes test data into the real database — which a too-broad `harness/**` glob once did. The guard lives in the harness files themselves so a later config edit cannot reintroduce it.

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

Set `NEXT_PUBLIC_APP_URL` to the origin the app is actually served from. Each provider's callback is `{APP_URL}/api/auth/{provider}/callback`, and that exact URL must also be registered on the provider's app.

This is the single most common reason a connection silently fails to happen. The consent screen sends the browser to whatever `redirect_uri` we ask for, so if `NEXT_PUBLIC_APP_URL` names a port the app is not serving — `http://localhost:4000` while `next dev` is on `3000` — the callback never runs, no code is exchanged, and nothing is stored. Nothing throws, because from the server's point of view the user simply never came back. `startConnect` therefore refuses to begin when the configured callback is a localhost origin whose port is not the one serving the request, and says which two origins disagree instead of handing the user a dead redirect.

`CRON_SECRET` authorizes the background-processing sweep at `GET /api/jobs/drain`. Set it in production; Vercel Cron sends it as a bearer token. Without it the sweep is disabled and processing relies on the client's own drain call.

`OAUTH_STATE_SECRET` signs the OAuth `state` parameter. If unset it falls back to `FIREBASE_ADMIN_PRIVATE_KEY`, so most deployments need not set it — but set it explicitly if you use OAuth without Firebase Admin.

**How a connection is made, and why it works this way**

```
POST /api/auth/{provider}   ← authenticated, returns { url }
    the caller's uid is signed into the OAuth `state` (HMAC, 10-minute TTL)
browser → provider consent screen
GET  /api/auth/{provider}/callback?code&state
    verify state → recover uid → exchange code
    → call the provider's identity endpoint to PROVE the token works
    → store at users/{uid}/connections/{provider}
```

Two properties this buys:

- **Connections are per-user.** The callback is a top-level redirect and carries no `Authorization` header, so the signed `state` is the only way to know whose connection it is. It doubles as the CSRF token.
- **"Connected" is proven, not assumed.** A code exchange can succeed and still yield a token every API call rejects — a revoked install, or a scope the user unticked. Nothing is stored until an identity call succeeds, so the tick in Settings means the connection works, and it names the account it belongs to.

Disconnecting is `POST /api/connect/{provider}/disconnect`.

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
| `POST` | `/api/connect/url` | Imports a pasted link: web page, hosted PDF/DOCX, or public GitHub repo. **Streams NDJSON** |
| `POST` | `/api/connect/{provider}/disconnect` | Removes this account's stored credential |
| `POST` | `/api/jobs/drain` | Claims and processes this user's queued documents |
| `GET` | `/api/jobs/drain` | Queue counts for the caller; with `CRON_SECRET`, sweeps orphaned work across users |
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

**Upload latency is the model call — and most of it was the model *choice*.** Measured with `harness/profile.harness.ts` over the fixture documents:

| stage | time |
|---|---|
| extracting | 6–116 ms |
| structuring | 37–200 ms |
| embedding | 365–5,100 ms |
| indexing | 20–200 ms |
| **analyzing** (one Cohere call) | **6,700–25,600 ms** |

Analysis is still the dominant stage, so optimizing storage, chunking, batching or indexing cannot yield much — they are already sub-second. And **raising concurrency makes it worse**: two documents in parallel took the resume from 102s to 180s, because Cohere throttles per account, so parallel requests queue and each one's latency inflates.

What did work was changing which model runs the extraction. `harness/model-bench.harness.ts` puts the real extraction prompt through each candidate and validates every result against the real schema, so speed can never be bought with worse extractions:

| model | 4 documents | resume throughput | quality |
|---|---|---|---|
| `command-r-08-2024` (was) | 157 s | 16 tok/s | 18 items, all grounded |
| `command-a-03-2025` (now) | **53 s** | 56 tok/s | 17 items, all grounded |
| `command-r7b-12-2024` | 35 s | 89 tok/s | **rejected — see below** |

End to end that took the resume from **124.7 s to 26.2 s** and the internship letter from **51.1 s to 12.3 s**, for the same 23 and 7 entities respectively. `command-r7b` is faster still and is deliberately not used: on the project report every one of the five items it extracted failed the evidence grounding check, and on the resume it returned objects where the schema requires strings. Speed bought by inventing quotes is not speed. `COHERE_CHAT_MODEL` selects the model, so moving to a newer one is a config change.

Two smaller costs went with it. An over-long evidence quote is now truncated instead of failing schema validation — one paragraph-length quote used to reject the whole extraction and buy a second full model call, and the truncated prefix is still verbatim and still grounding-checked. And the startup key diagnostic, a real chat call on every cold process, is now opt-in behind `COHERE_DIAGNOSTICS=1`.

An earlier attempt to cut output tokens by *instructing* the model to bound its quote lengths was measured and **made totals worse**; it was reverted rather than kept on the strength of the theory.

Latency still varies several-fold across runs for identical work, which is provider-side queueing. So the architectural fix stands and still matters: upload stores the bytes and returns, and analysis happens in a background drain (see *Upload does not wait for analysis*). Stage timings are recorded on every `StageRecord.ms` and surfaced on `IngestStats.timings` so this stays measurable rather than argued about.

**Scanned-document quality.** OCR runs through Tesseract with sharp preprocessing. Low-resolution scans yield poor text, and the evidence rule then correctly rejects extractions it cannot ground — a failure that is visible rather than silent, but a failure.

**Insights role catalogue is reference data.** The role rubrics in `lib/insights.ts` are a fixed catalogue, and gap analysis is measured against them. The user's side of that comparison — every skill, project and credential — comes entirely from their own documents.

---

## License

Private project.
