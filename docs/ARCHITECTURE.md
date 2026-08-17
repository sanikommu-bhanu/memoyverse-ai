# MemoryVerse AI — Architecture & AI Workflow

## Complete System Diagram

```
┌─────────────────────────────────────────────────────────┐
│                   MEMORYVERSE AI                        │
│           AI-Powered Digital Identity System            │
└─────────────────────────────────────────────────────────┘

                         USER
                           │
              ┌────────────▼────────────┐
              │     Next.js 14 App      │
              │   Mobile-first UI       │
              │   http://localhost:3000 │
              └────────────┬────────────┘
                           │
       ┌───────────────────┼───────────────────┐
       │                   │                   │
  POST /upload         GET /search         POST /chat
       │                   │                   │
       ▼                   ▼                   ▼
┌─────────────────────────────────────────────────────┐
│                  PROCESSING LAYER                    │
│                                                     │
│  extract.ts        vector.ts          rag.ts        │
│  PDF → text        embedQuery()       retrieveTop() │
│  DOCX → text       cosine()           generate()    │
│  TXT → text        topK sort          citeSources() │
│                                                     │
│              analyze.ts                             │
│         ┌──────────────────────┐                   │
│         │  command-r-08-2024 │                   │
│         │  → title             │                   │
│         │  → category (8 types)│                   │
│         │  → 2-sentence summary│                   │
│         │  → skills[]          │                   │
│         │  → organizations[]   │                   │
│         │  → dates[]           │                   │
│         │  → confidence 0-100  │                   │
│         └──────────────────────┘                   │
│                    +                               │
│         ┌──────────────────────┐                   │
│         │  embed-english-v3.0  │                   │
│         │  → float[1024]        │ ← Real vectors    │
│         └──────────────────────┘                   │
└─────────────────────────────────────────────────────┘
                           │
                           ▼
              ┌────────────────────────┐
              │      store.ts          │
              │   data/store.json      │
              │                        │
              │  {                     │
              │    docs: [{            │
              │      id, title, cat,   │
              │      summary,          │
              │      entities,         │
              │      embedding: [1024]  │ ← Stored vectors
              │      rawText,          │
              │      year, confidence  │
              │    }],                 │
              │    chat: [...],        │
              │    profile: {...},     │
              │    tokens: {...}       │ ← OAuth tokens
              │  }                     │
              └────────────────────────┘
```

## RAG Pipeline (Per Chat Message)

```
User: "What are my strongest AI skills?"
                    │
                    ▼
         ┌──────────────────────┐
         │   embed(question)    │
         │  embed-english-v3.0  │
         │  → queryVec[1024]     │
         └──────────┬───────────┘
                    │
                    ▼
         ┌──────────────────────┐
         │   cosine(q, each doc)│
         │                      │
         │  score = dot(a,b) /  │
         │    (|a| × |b|)       │
         │                      │
         │  Sort ↓, take top 6  │
         └──────────┬───────────┘
                    │
                    ▼
         ┌──────────────────────┐
         │  Build RAG Context   │
         │                      │
         │ [Certificate] Google │
         │ TF Dev (2024)        │
         │ Skills: TF, Python   │
         │ --- (x6 docs) ---    │
         └──────────┬───────────┘
                    │
                    ▼
         ┌──────────────────────┐
         │ command-r-08-2024  │
         │                      │
         │  "Answer using ONLY  │
         │  retrieved docs.     │
         │  Cite titles."       │
         │                      │
         │  → Grounded answer   │
         │  → Source list + %   │
         └──────────────────────┘
```

## Embedding Dimension Comparison

```
Local fallback (no API key):  128-dim  (VOCAB hash, fast, offline)
embed-english-v3.0 (Cohere):  1024-dim  (real semantic vectors)
text-embedding-ada-002:       1536-dim (OpenAI, paid)
```

## OAuth Integration Architecture

```
User clicks "Connect GitHub"
           │
           ▼
   POST /api/auth/github   (Firebase ID token attached)
   → resolves uid, signs it into an HMAC `state` (10 min TTL)
   → returns { url }; the browser navigates to it
           │
           ▼ (user approves)
   GitHub redirects to:
   /api/auth/github/callback?code=xxx&state=<signed>
           │
           ▼
   verifyState(state) → uid          (forged/expired ⇒ nothing stored)
   exchangeCode()     → access_token
   githubFetch("/user") → proves the token works, names the account
   setConnection(uid, {...})          users/{uid}/connections/github
           │
           ▼
   User clicks "Import" in Settings
           │
           ▼
   /api/connect/github (POST, authenticated)
   getAccessToken(uid, "github")
   githubFetch("/user/repos") → repos[]
   ingestMany() → the shared pipeline, one document per repo
           │
           ▼
   Repos appear in Journey + Graph + Search
```

Two properties this flow is built around:

**The uid travels in the `state`.** The callback is a top-level redirect from
GitHub and carries no Authorization header, so it has no other way to know which
account is connecting. Signing the uid into `state` — which also makes it a real
CSRF token — is what allows the credential to be stored against the right user.
An earlier version stored every user's token in one process-global map, so one
person connecting GitHub made every account read as connected and import against
that person's token.

**"Connected" is proven, not assumed.** The callback calls the provider's own
identity endpoint before recording anything. A code exchange can succeed and
still yield a token the API rejects (revoked install, declined scope); storing
that would show a connection that does not work.

## Technology Stack

| Layer | Technology | Purpose |
|-------|-----------|---------|
| Framework | Next.js 14 App Router | Full-stack React |
| Styling | Tailwind CSS + custom CSS | Mobile-first design system |
| LLM | `command-r-08-2024` | Analysis, RAG, resume, portfolio |
| Embeddings | `embed-english-v3.0` | 1024-dim semantic vectors |
| Vector Math | TypeScript (`lib/vector.ts`) | Cosine similarity |
| PDF Parsing | `pdf-parse` | Text extraction |
| DOCX Parsing | `mammoth` | Word doc extraction |
| Storage | Node.js fs + JSON | File-based vector store |
| OAuth | Custom (`lib/oauth.ts`) | GitHub, Google, LinkedIn, Microsoft |
| API | Next.js Route Handlers | REST endpoints |
