export type DocCat = "Certifications"|"Projects"|"Internships"|"Skills"|"Academics"|"Achievements"|"Resume"|"Other";

export interface Entities {
  skills: string[];
  orgs: string[];
  dates: string[];
  tech: string[];
}

export interface DocChunk {
  text: string;
  embedding: number[];
  embeddingSource?: "cohere" | "local";
}

export interface MemDoc {
  id: string;
  title: string;
  cat: DocCat;
  fileName: string;
  mime: string;
  rawText: string;
  summary: string;
  entities: Entities;
  year: string;
  confidence: number;
  embedding: number[];
  embeddingSource?: "cohere" | "local";
  embeddingDim?: number;
  uploadedAt: string;
  source?: string; // "github" | "drive" | "linkedin" | "onedrive" | "upload"
  contentHash?: string; // SHA-256 of the raw uploaded bytes, used for duplicate detection
  chunks?: DocChunk[]; // overlapping text chunks with their own embeddings, for retrieval over long documents
}

export interface ChatMsg {
  id: string;
  role: "user" | "assistant";
  content: string;
  sources?: { id: string; title: string; score: number }[];
  /**
   * Whether every claim in the answer was traced back to the user's documents.
   * Recorded per message so an unverified answer stays identifiable in the
   * history, not just at the moment it was generated.
   */
  grounded?: boolean;
  at: string;
}

export interface Profile {
  name: string;
  email: string;
  title: string;
  location: string;
  bio: string;
  avatar?: string;
  fcmToken?: string;
}

export interface OAuthTokens {
  github?: string;
  google?: string;
  linkedin?: string;
  microsoft?: string;
}

export interface AppNotification {
  id: string;
  title: string;
  body: string;
  type: string; // "upload" | "ai" | "resume" | "portfolio" | "system" | "insight"
  at: string;
  read: boolean;
}

export interface LocalAuth {
  email: string;
  name: string;
  passwordHash: string;
}

export interface Store {
  docs: MemDoc[];
  chat: ChatMsg[];
  profile: Profile | null;
  tokens: OAuthTokens;
  notifications: AppNotification[];
  localAuth: LocalAuth | null;
}
