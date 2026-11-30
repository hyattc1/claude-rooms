// The shared room state. One Room per joined session, owned by the MCP
// server process. It wraps a Yjs document and knows nothing about the
// network: src/transport carries document updates between peers and reports
// who it can hear.
//
// Document layout:
//   actors       Y.Map<peer id, ActorRecord>   who is here and what they are doing
//   locks        Y.Map<file key, LockEntry>    who is editing which file
//   territories  Y.Map<peer id, Territory>     declared areas of work
//   notes        Y.Array<Note>                 short human-initiated messages
//   meta         Y.Map                         schema version
//
// Presence is not stored in the document. A peer is online while the
// transport keeps hearing from it (see presence.ts), so nothing in the
// document can be stuck "online".
//
// Nothing is ever deleted from the maps. Releasing a lock writes null over
// it. A delete would travel only in Yjs's delete set, which the state vector
// does not cover, so a peer that missed one could never notice. An overwrite
// is an ordinary insert, and the anti-entropy pass in sync.ts repairs those.
//
// Trust: the document is writable by every peer, so everything read from it
// is validated and clamped (see readActor and friends) before use.

import * as Y from "yjs";

import { appendAuditEntry } from "./audit.ts";
import { Presence } from "./presence.ts";
import { fileKey, splitFileKey, type GitSnapshot } from "./repo.ts";
import { cleanBool, cleanDirtyPath, cleanInt, cleanList, cleanRelPath, cleanText, isRecord, refText } from "./sanitize.ts";
import { scrubSecrets } from "./scrub.ts";
import { globsMatch, normalizeGlob } from "./territory.ts";

export const SCHEMA_VERSION = 3;

export const LIMITS = {
  name: 32,
  focus: 200,
  summary: 200,
  prompt: 160,
  purpose: 200,
  note: 500,
  commit: 120,
  branch: 120,
  repo: 120,
  recentFiles: 12,
  dirtyFiles: 60,
  commits: 5,
  globs: 20,
  notes: 50,
  actorsShown: 24,
} as const;

/** How far another peer's clock may differ from ours before we stop honoring
 *  its lock timestamps. */
const CLOCK_SKEW_ALLOWANCE_MS = 2 * 60 * 1000;
/** A departed peer's locks are deleted after this long, so a brief network
 *  drop does not cost them their locks. */
const OFFLINE_LOCK_GRACE_MS = 3 * 60 * 1000;
/** Offline teammates stay visible this long so "who was here" is answerable. */
const OFFLINE_VISIBLE_MS = 8 * 60 * 60 * 1000;
/** Every peer sends a heartbeat every 20 seconds, so after this long a
 *  newcomer has heard from everyone who is really there. */
export const PRESENCE_WARM_UP_MS = 45 * 1000;
const LOCK_REFRESH_MIN_MS = 60_000;
const LABEL_HOLD_MS = 10 * 60_000;
const REASSERT_WINDOW_MS = 30_000;
const REASSERT_MAX_PER_WINDOW = 4;
export const DEFAULT_TERRITORY_TTL_MS = 2 * 60 * 60 * 1000;
export const TERRITORY_CLAIM_RATE_LIMIT_MS = 15 * 1000;
export const NOTE_RATE_LIMIT_MS = 10 * 1000;
const NOTE_TTL_MS = 12 * 60 * 60 * 1000;

export type ActorStatus = "working" | "idle" | "waiting";

export interface SharedGit {
  repo_id: string;
  repo: string;
  branch: string;
  head: string;
  dirty: boolean;
  dirty_files: string[];
  dirty_truncated: boolean;
  recent_commits: string[];
  /** Opaque fingerprint of the machine and working directory. Two sessions
   *  with the same value are looking at the very same files. */
  tree: string;
}

export interface RecentFile {
  repo_id: string;
  path: string;
  at_ms: number;
}

export interface LastAction {
  type: string;
  summary: string;
  files: string[];
  at_ms: number;
}

export interface PlanState {
  in_plan_mode: boolean;
  summary: string;
  steps_total: number;
  steps_done: number;
  updated_at_ms: number;
}

export interface ActorRecord {
  id: string;
  name: string;
  focus: string;
  status: ActorStatus;
  status_since_ms: number;
  git: SharedGit | null;
  recent_files: RecentFile[];
  last_action: LastAction | null;
  plan: PlanState | null;
  last_prompt: { text: string; at_ms: number } | null;
  redactions_count: number;
  joined_at_ms: number;
  updated_at_ms: number;
  /** Set when the peer left on purpose, as opposed to dropping off. */
  left_at_ms: number;
  client_version: string;
}

export interface LockEntry {
  by: string;
  at_ms: number;
  ttl_ms: number;
}

export interface Territory {
  repo_id: string;
  globs: string[];
  purpose: string;
  at_ms: number;
  ttl_ms: number;
}

export interface Note {
  id: string;
  from: string;
  name: string;
  text: string;
  at_ms: number;
}

// ---------- views (validated, ready to render) ----------

export interface ActorView extends ActorRecord {
  /** Display name, made unique within the room. */
  label: string;
  online: boolean;
  is_me: boolean;
  territory: Territory | null;
  /** Files this actor currently holds, as "repo_id#path" keys. */
  lock_keys: string[];
  /** Local time we last saw this record change. Immune to clock skew. */
  seen_ms: number;
}

export interface LockView {
  key: string;
  repo_id: string;
  path: string;
  by: string;
  by_label: string;
  mine: boolean;
  at_ms: number;
  expires_in_ms: number;
}

export interface NoteView extends Note {
  label: string;
  mine: boolean;
}

export interface OverlapView {
  kind: "dirty" | "territory" | "lock";
  repo_id: string;
  path: string;
  teammate: string;
  detail: string;
}

export interface RoomView {
  schema_version: number;
  room_code: string;
  me: ActorView;
  teammates: ActorView[];
  online_count: number;
  locks: LockView[];
  notes: NoteView[];
  overlaps: OverlapView[];
}

export interface HeldLock {
  key: string;
  path: string;
  by: string;
  by_label: string;
  at_ms: number;
  branch: string;
}

export type AcquireResult = { ok: true; acquired: string[] } | { ok: false; held: HeldLock[] };

// ---------- validation of untrusted document content ----------

function readGit(raw: unknown): SharedGit | null {
  if (!isRecord(raw)) return null;
  const repo_id = refText(raw.repo_id, LIMITS.repo);
  if (!repo_id) return null;
  return {
    repo_id,
    repo: refText(raw.repo, LIMITS.repo) || repo_id,
    branch: refText(raw.branch, LIMITS.branch),
    head: cleanText(raw.head, 16),
    dirty: cleanBool(raw.dirty),
    dirty_files: cleanList(raw.dirty_files, LIMITS.dirtyFiles, (v) => cleanDirtyPath(v) || null),
    dirty_truncated: cleanBool(raw.dirty_truncated),
    recent_commits: cleanList(raw.recent_commits, LIMITS.commits, (v) => cleanText(v, LIMITS.commit) || null),
    tree: cleanText(raw.tree, 32).replace(/[^a-f0-9]/g, ""),
  };
}

export function readActor(id: string, raw: unknown): ActorRecord | null {
  if (!isRecord(raw)) return null;
  const name = cleanText(raw.name, LIMITS.name).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!name) return null;
  const status: ActorStatus = raw.status === "working" || raw.status === "waiting" ? raw.status : "idle";
  let last_action: LastAction | null = null;
  if (isRecord(raw.last_action)) {
    last_action = {
      type: cleanText(raw.last_action.type, 24) || "edit",
      summary: cleanText(raw.last_action.summary, LIMITS.summary),
      files: cleanList(raw.last_action.files, 5, (v) => cleanRelPath(v) || null),
      at_ms: cleanInt(raw.last_action.at_ms, 0, Number.MAX_SAFE_INTEGER),
    };
  }
  let plan: PlanState | null = null;
  if (isRecord(raw.plan)) {
    const total = cleanInt(raw.plan.steps_total, 0, 999);
    plan = {
      in_plan_mode: cleanBool(raw.plan.in_plan_mode),
      summary: cleanText(raw.plan.summary, LIMITS.summary),
      steps_total: total,
      steps_done: Math.min(total, cleanInt(raw.plan.steps_done, 0, 999)),
      updated_at_ms: cleanInt(raw.plan.updated_at_ms, 0, Number.MAX_SAFE_INTEGER),
    };
    if (!plan.in_plan_mode && !plan.summary && plan.steps_total === 0) plan = null;
  }
  let last_prompt: ActorRecord["last_prompt"] = null;
  if (isRecord(raw.last_prompt)) {
    const text = cleanText(raw.last_prompt.text, LIMITS.prompt);
    if (text) last_prompt = { text, at_ms: cleanInt(raw.last_prompt.at_ms, 0, Number.MAX_SAFE_INTEGER) };
  }
  return {
    id,
    name,
    focus: cleanText(raw.focus, LIMITS.focus),
    status,
    status_since_ms: cleanInt(raw.status_since_ms, 0, Number.MAX_SAFE_INTEGER),
    git: readGit(raw.git),
    recent_files: cleanList(raw.recent_files, LIMITS.recentFiles, (v) => {
      if (!isRecord(v)) return null;
      const path = cleanRelPath(v.path);
      const repo_id = cleanText(v.repo_id, LIMITS.repo);
      return path && repo_id ? { repo_id, path, at_ms: cleanInt(v.at_ms, 0, Number.MAX_SAFE_INTEGER) } : null;
    }),
    last_action,
    plan,
    last_prompt,
    redactions_count: cleanInt(raw.redactions_count, 0, 1_000_000),
    joined_at_ms: cleanInt(raw.joined_at_ms, 0, Number.MAX_SAFE_INTEGER),
    updated_at_ms: cleanInt(raw.updated_at_ms, 0, Number.MAX_SAFE_INTEGER),
    left_at_ms: cleanInt(raw.left_at_ms, 0, Number.MAX_SAFE_INTEGER),
    client_version: cleanText(raw.client_version, 24),
  };
}

function readLock(raw: unknown): LockEntry | null {
  if (!isRecord(raw)) return null;
  const by = cleanText(raw.by, 64);
  if (!by) return null;
  return {
    by,
    at_ms: cleanInt(raw.at_ms, 0, Number.MAX_SAFE_INTEGER),
    ttl_ms: cleanInt(raw.ttl_ms, 1000, 24 * 60 * 60 * 1000, 30 * 60 * 1000),
  };
}

function readTerritory(raw: unknown): Territory | null {
  if (!isRecord(raw)) return null;
  const globs = cleanList(raw.globs, LIMITS.globs, (v) => (typeof v === "string" ? normalizeGlob(v) : "") || null);
  const repo_id = cleanText(raw.repo_id, LIMITS.repo);
  if (globs.length === 0 || !repo_id) return null;
  return {
    repo_id,
    globs,
    purpose: cleanText(raw.purpose, LIMITS.purpose),
    at_ms: cleanInt(raw.at_ms, 0, Number.MAX_SAFE_INTEGER),
    ttl_ms: cleanInt(raw.ttl_ms, 1000, 24 * 60 * 60 * 1000, DEFAULT_TERRITORY_TTL_MS),
  };
}

function readNote(raw: unknown): Note | null {
  if (!isRecord(raw)) return null;
  const text = cleanText(raw.text, LIMITS.note);
  const from = cleanText(raw.from, 64);
  const id = cleanText(raw.id, 40);
  if (!text || !from || !id) return null;
  return { id, from, name: cleanText(raw.name, LIMITS.name), text, at_ms: cleanInt(raw.at_ms, 0, Number.MAX_SAFE_INTEGER) };
}

/** Does `path` fall under a dirty entry? Entries ending in "/" are untracked
 *  directories and cover everything beneath them. */
export function dirtyCovers(dirty: readonly string[], path: string): boolean {
  for (const d of dirty) {
    if (d === path) return true;
    if (d.endsWith("/") && path.startsWith(d)) return true;
  }
  return false;
}

// ---------- the room ----------

export interface RoomOpts {
  roomCode: string;
  peerId: string;
  name: string;
  lockTtlMs: number;
  clientVersion?: string;
  /** For the redaction audit log. Both optional. */
  sessionId?: string;
  dataDir?: string;
  /** Injectable clock, for tests. */
  now?: () => number;
  /** How long after creation unheard lock holders are assumed present. */
  warmUpMs?: number;
}

export class Room {
  readonly roomCode: string;
  readonly peerId: string;
  readonly doc: Y.Doc;
  readonly presence: Presence;
  name: string;
  lockTtlMs: number;

  private readonly actors: Y.Map<unknown>;
  private readonly locks: Y.Map<unknown>;
  private readonly territories: Y.Map<unknown>;
  private readonly notes: Y.Array<unknown>;
  private readonly now: () => number;
  private readonly clientVersion: string;
  private sessionId: string | undefined;
  private readonly dataDir: string | undefined;

  /** Local time each actor record last changed, for skew-free "ago" text. */
  private readonly seenAt = new Map<string, number>();
  /** Local time we first noticed a lock holder was offline. */
  private readonly offlineSince = new Map<string, number>();
  /** My own holds. `touched` is a performance.now() reading of the last time
   *  I took or refreshed the hold, used to tell whether a git snapshot is
   *  older than it. `pending`: taken in PreToolUse, edit not confirmed yet.
   *  `claimed`: taken over by hand and not yet edited. */
  private readonly mine = new Map<string, { at_ms: number; touched: number; pending: boolean; claimed: boolean }>();
  /** Until this performance.now() reading, lock holders we have not heard
   *  from yet are assumed present. */
  private warmUntil: number;
  /** My own record. This copy is the source of truth: if the document ever
   *  disagrees (a concurrent write from an earlier session of mine, or a
   *  peer overwriting my entry), the document is corrected from it. */
  private selfRecord: ActorRecord;
  private reasserts: number[] = [];
  private lastTerritoryClaimMs = 0;
  private lastNoteMs = 0;
  private destroyed = false;
  private readonly changeListeners = new Set<() => void>();

  constructor(opts: RoomOpts) {
    this.roomCode = opts.roomCode;
    this.peerId = opts.peerId;
    this.name = opts.name;
    this.lockTtlMs = opts.lockTtlMs;
    this.clientVersion = opts.clientVersion ?? "";
    this.sessionId = opts.sessionId;
    this.dataDir = opts.dataDir;
    this.now = opts.now ?? Date.now;

    this.doc = new Y.Doc();
    this.actors = this.doc.getMap("actors");
    this.locks = this.doc.getMap("locks");
    this.territories = this.doc.getMap("territories");
    this.notes = this.doc.getArray("notes");
    this.presence = new Presence(this.peerId, { now: this.now });
    this.warmUntil = performance.now() + (opts.warmUpMs ?? PRESENCE_WARM_UP_MS);

    this.actors.observe((event, transaction) => {
      const t = this.now();
      for (const key of event.keysChanged) {
        // A record we are meeting for the first time, already departed, was
        // last active when it says it was, not now. Otherwise everyone who
        // ever left would show as "left just now" to each newcomer.
        const rec = this.seenAt.has(key) || transaction.local ? null : readActor(key, this.actors.get(key));
        const then = rec && (rec.left_at_ms > 0 || !this.presence.isOnline(key)) ? Math.max(rec.left_at_ms, rec.updated_at_ms) : 0;
        this.seenAt.set(key, then > 0 ? Math.min(t, then) : t);
      }
      if (!transaction.local && event.keysChanged.has(this.peerId)) queueMicrotask(() => this.reassertSelf());
    });
    this.doc.on("update", () => this.emitChange());
    this.presence.onChange(() => this.emitChange());

    const t0 = this.now();
    this.selfRecord = this.blankSelf(t0);
    this.doc.transact(() => {
      const meta = this.doc.getMap("meta");
      const cur = meta.get("schema_version");
      if (typeof cur !== "number" || cur < SCHEMA_VERSION) meta.set("schema_version", SCHEMA_VERSION);
      this.actors.set(this.peerId, this.selfRecord);
    });
  }

  /** Called when someone else's write landed on my record. A resumed session
   *  reuses its peer id, so the usual cause is my own earlier record arriving
   *  from a teammate: keep its join time (labels stay stable) and put the
   *  current state back on top. */
  private reassertSelf(): void {
    if (this.destroyed) return;
    // Two live processes with one identity (the same session resumed in two
    // terminals) would correct each other forever. Cap how often we do it.
    const t = performance.now();
    this.reasserts = this.reasserts.filter((at) => t - at < REASSERT_WINDOW_MS);
    if (this.reasserts.length >= REASSERT_MAX_PER_WINDOW) return;
    const stored = readActor(this.peerId, this.actors.get(this.peerId));
    if (stored && stored.joined_at_ms > 0 && stored.joined_at_ms < this.selfRecord.joined_at_ms) {
      this.selfRecord = { ...this.selfRecord, joined_at_ms: stored.joined_at_ms };
    }
    if (stored && JSON.stringify(stored) === JSON.stringify(this.selfRecord)) return;
    this.reasserts.push(t);
    this.doc.transact(() => this.actors.set(this.peerId, this.selfRecord));
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /** Subscribe to any document or presence change. Returns an unsubscribe. */
  onChange(fn: () => void): () => void {
    this.changeListeners.add(fn);
    return () => this.changeListeners.delete(fn);
  }

  private emitChange(): void {
    for (const fn of this.changeListeners) {
      try {
        fn();
      } catch {
        // a listener must never break document handling
      }
    }
  }

  private blankSelf(t: number): ActorRecord {
    return {
      id: this.peerId,
      name: this.name,
      focus: "",
      status: "idle",
      status_since_ms: t,
      git: null,
      recent_files: [],
      last_action: null,
      plan: null,
      last_prompt: null,
      redactions_count: 0,
      joined_at_ms: t,
      updated_at_ms: t,
      left_at_ms: 0,
      client_version: this.clientVersion,
    };
  }

  private self(): ActorRecord {
    return this.selfRecord;
  }

  // ---------- presence ----------

  /** Peers we are hearing from, minus any whose own record says they left.
   *  The goodbye message is best effort and can be lost or overtaken by a
   *  late frame; the record is part of the document and is not. */
  onlinePeerIds(): Set<string> {
    const out = this.presence.online();
    for (const id of out) {
      if (id !== this.peerId && this.hasLeft(id)) out.delete(id);
    }
    return out;
  }

  /** Does this peer have a usable record in the room? */
  knowsActor(peerId: string): boolean {
    return readActor(peerId, this.actors.get(peerId)) !== null;
  }

  actorCount(): number {
    return this.actors.size;
  }

  isOnline(peerId: string): boolean {
    if (peerId === this.peerId) return true;
    return this.presence.isOnline(peerId) && !this.hasLeft(peerId);
  }

  private hasLeft(peerId: string): boolean {
    const raw = this.actors.get(peerId);
    return isRecord(raw) && typeof raw.left_at_ms === "number" && raw.left_at_ms > 0;
  }

  // ---------- writing my own record ----------

  private scrub(field: string, value: string, max: number): { text: string; redactions: number } {
    const r = scrubSecrets(value);
    if (r.redactedCount > 0 && this.dataDir && this.sessionId) {
      appendAuditEntry(this.dataDir, this.sessionId, {
        field,
        patterns: r.redactionsByPattern,
        input_len: value.length,
        redacted_count: r.redactedCount,
      });
    }
    return { text: cleanText(r.scrubbed, max), redactions: r.redactedCount };
  }

  /** Apply a change to my record. Skips the write entirely when nothing
   *  changed, so periodic refreshes cost no network traffic. Returns true if
   *  the document was updated. */
  private updateSelf(mutate: (rec: ActorRecord) => number | void): boolean {
    if (this.destroyed) return false;
    const before = this.selfRecord;
    const after: ActorRecord = structuredClone(before);
    const redactions = mutate(after) ?? 0;
    after.id = this.peerId;
    after.name = this.name;
    after.redactions_count = before.redactions_count + redactions;
    const strip = (r: ActorRecord): string => JSON.stringify({ ...r, updated_at_ms: 0 });
    if (strip(before) === strip(after)) return false;
    after.updated_at_ms = this.now();
    // Normalize through the same reader peers use, so what we hold in memory
    // is exactly what they will see.
    this.selfRecord = readActor(this.peerId, after) ?? after;
    this.doc.transact(() => this.actors.set(this.peerId, this.selfRecord));
    return true;
  }

  setFocus(focus: string): string {
    const s = this.scrub("focus", focus, LIMITS.focus);
    this.updateSelf((r) => {
      r.focus = s.text;
      return s.redactions;
    });
    return s.text;
  }

  setStatus(status: ActorStatus): void {
    this.updateSelf((r) => {
      if (r.status === status) return;
      r.status = status;
      r.status_since_ms = this.now();
    });
  }

  setPlanMode(inPlanMode: boolean): void {
    this.updateSelf((r) => {
      const cur = r.plan;
      if ((cur?.in_plan_mode ?? false) === inPlanMode) return;
      const next: PlanState = { in_plan_mode: inPlanMode, summary: cur?.summary ?? "", steps_total: cur?.steps_total ?? 0, steps_done: cur?.steps_done ?? 0, updated_at_ms: this.now() };
      r.plan = next.in_plan_mode || next.summary || next.steps_total > 0 ? next : null;
    });
  }

  setPlan(summary: string, stepsTotal: number, stepsDone: number): PlanState {
    const s = this.scrub("plan.summary", summary, LIMITS.summary);
    const total = cleanInt(stepsTotal, 0, 999);
    const plan: PlanState = {
      in_plan_mode: this.self().plan?.in_plan_mode ?? false,
      summary: s.text,
      steps_total: total,
      steps_done: Math.min(total, cleanInt(stepsDone, 0, 999)),
      updated_at_ms: this.now(),
    };
    this.updateSelf((r) => {
      r.plan = plan;
      return s.redactions;
    });
    return plan;
  }

  clearPlan(): void {
    this.updateSelf((r) => {
      r.plan = r.plan?.in_plan_mode ? { ...r.plan, summary: "", steps_total: 0, steps_done: 0 } : null;
    });
  }

  setLastPrompt(text: string | null): void {
    if (text === null) {
      this.updateSelf((r) => {
        r.last_prompt = null;
      });
      return;
    }
    const s = this.scrub("last_prompt", text, LIMITS.prompt);
    this.updateSelf((r) => {
      r.last_prompt = s.text ? { text: s.text, at_ms: this.now() } : null;
      return s.redactions;
    });
  }

  setGit(snap: GitSnapshot | null): void {
    let redactions = 0;
    let git: SharedGit | null = null;
    if (snap) {
      const commits: string[] = [];
      for (const c of snap.recent_commits.slice(0, LIMITS.commits)) {
        const s = this.scrub("git.commit", c, LIMITS.commit);
        redactions += s.redactions;
        if (s.text) commits.push(s.text);
      }
      git = readGit({ ...snap, recent_commits: commits });
    }
    this.updateSelf((r) => {
      // A refresh without commits keeps the commits we already have for the
      // same head.
      if (git && git.recent_commits.length === 0 && r.git && r.git.head === git.head && r.git.repo_id === git.repo_id) {
        git = { ...git, recent_commits: r.git.recent_commits };
      }
      r.git = git;
      return redactions;
    });
  }

  /** Record a completed edit. */
  recordEdit(tool: string, files: Array<{ repo_id: string; path: string }>): void {
    if (files.length === 0) return;
    const t = this.now();
    this.updateSelf((r) => {
      const merged = [...files.map((f) => ({ ...f, at_ms: t })), ...r.recent_files.filter((old) => !files.some((f) => f.repo_id === old.repo_id && f.path === old.path))];
      r.recent_files = merged.slice(0, LIMITS.recentFiles);
      const first = files[0].path;
      r.last_action = {
        type: cleanText(tool.toLowerCase(), 24) || "edit",
        summary: files.length === 1 ? `edited ${first}` : `edited ${first} and ${files.length - 1} more`,
        files: files.slice(0, 5).map((f) => f.path),
        at_ms: t,
      };
    });
  }

  // ---------- locks ----------

  private lockIsActive(entry: LockEntry, t: number, online: Set<string>): boolean {
    if (entry.by === this.peerId) return t - entry.at_ms <= entry.ttl_ms;
    // Just after joining we have the document but have not heard from every
    // peer yet. Until we have had the chance to, a holder counts as present
    // unless its own record says it left. Otherwise a newcomer would walk
    // straight over holds it had only just learned about.
    const present = online.has(entry.by) || (performance.now() < this.warmUntil && !this.hasLeft(entry.by));
    if (!present) return false;
    return t - entry.at_ms <= entry.ttl_ms + CLOCK_SKEW_ALLOWANCE_MS;
  }

  private heldBy(key: string, entry: LockEntry, labels: Map<string, string>): HeldLock {
    const holder = readActor(entry.by, this.actors.get(entry.by));
    return { key, path: splitFileKey(key).path, by: entry.by, by_label: labels.get(entry.by) ?? "a teammate", at_ms: entry.at_ms, branch: holder?.git?.branch ?? "" };
  }

  /** Write a hold of mine to the document and to the local record of what I
   *  hold. The local record is the source of truth for my own holds. */
  private hold(key: string, t: number, flags: { pending: boolean; claimed: boolean }): void {
    // Every write to the document stays in its history. A file edited fifty
    // times in a minute does not need fifty new timestamps: one a minute
    // keeps the hold alive just as well.
    const entry = readLock(this.locks.get(key));
    const fresh = entry !== null && entry.by === this.peerId && entry.ttl_ms === this.lockTtlMs && t - entry.at_ms >= 0 && t - entry.at_ms < Math.min(LOCK_REFRESH_MIN_MS, this.lockTtlMs / 4);
    const at = fresh ? entry.at_ms : t;
    if (!fresh) this.locks.set(key, { by: this.peerId, at_ms: t, ttl_ms: this.lockTtlMs } satisfies LockEntry);
    this.mine.set(key, { at_ms: at, touched: performance.now(), pending: flags.pending, claimed: flags.claimed });
  }

  /** Take or refresh locks on all `keys`, or none of them if a teammate holds
   *  any. The check and the write happen in one transaction on the local
   *  document. Two peers can still both succeed if they act within the same
   *  network round trip; the CRDT then picks one winner and confirmEdit()
   *  tells the other. */
  tryAcquire(keys: string[]): AcquireResult {
    const t = this.now();
    const online = this.onlinePeerIds();
    const labels = this.labels();
    const held: HeldLock[] = [];
    let acquired: string[] = [];
    this.doc.transact(() => {
      for (const key of keys) {
        const entry = readLock(this.locks.get(key));
        if (entry && entry.by !== this.peerId && this.lockIsActive(entry, t, online)) held.push(this.heldBy(key, entry, labels));
      }
      if (held.length > 0) return;
      // Pending until the edit is confirmed: the file is still clean on disk,
      // and must not be released for that reason.
      for (const key of keys) this.hold(key, t, { pending: true, claimed: this.mine.get(key)?.claimed ?? false });
      acquired = [...keys];
    });
    return held.length > 0 ? { ok: false, held } : { ok: true, acquired };
  }

  /** Called after an edit completes. Refreshes the locks we still hold and
   *  reports any that a teammate now holds instead (a lost race). */
  confirmEdit(keys: string[]): HeldLock[] {
    const t = this.now();
    const online = this.onlinePeerIds();
    const labels = this.labels();
    const lost: HeldLock[] = [];
    this.doc.transact(() => {
      for (const key of keys) {
        const entry = readLock(this.locks.get(key));
        if (entry && entry.by !== this.peerId && this.lockIsActive(entry, t, online)) {
          this.mine.delete(key);
          lost.push(this.heldBy(key, entry, labels));
          continue;
        }
        this.hold(key, t, { pending: false, claimed: false });
      }
    });
    return lost;
  }

  /** Take locks regardless of who holds them. Only ever called on an explicit
   *  human request. Returns the previous holders. */
  forceAcquire(keys: string[]): HeldLock[] {
    const t = this.now();
    const labels = this.labels();
    const previous: HeldLock[] = [];
    this.doc.transact(() => {
      for (const key of keys) {
        const entry = readLock(this.locks.get(key));
        if (entry && entry.by !== this.peerId) previous.push({ ...this.heldBy(key, entry, labels), branch: "" });
        // Claimed: the file is clean in the taker's tree until they edit it,
        // so the usual "clean means done" rule must not release it yet.
        this.hold(key, t, { pending: false, claimed: true });
      }
    });
    return previous;
  }

  releaseLocks(keys: string[]): number {
    let n = 0;
    this.doc.transact(() => {
      for (const key of keys) {
        const entry = readLock(this.locks.get(key));
        this.mine.delete(key);
        if (entry && entry.by === this.peerId) {
          this.locks.set(key, null);
          n += 1;
        }
      }
    });
    return n;
  }

  myLockKeys(): string[] {
    const out: string[] = [];
    const t = this.now();
    for (const [key, raw] of this.locks) {
      const entry = readLock(raw);
      if (entry && entry.by === this.peerId && t - entry.at_ms <= entry.ttl_ms) out.push(key);
    }
    return out;
  }

  releaseAllMine(): number {
    const mine: string[] = [];
    for (const [key, raw] of this.locks) {
      if (readLock(raw)?.by === this.peerId) mine.push(key);
    }
    return this.releaseLocks(mine);
  }

  /** A lock exists to protect uncommitted work. Once a file I locked has no
   *  uncommitted changes (committed, or reverted), the lock has done its job.
   *
   *  `dirtyFiles` comes from a `git status` that takes time to run, so it
   *  describes the tree as it was at `asOf` (a performance.now() reading
   *  taken before git started). A hold touched after that is newer than the
   *  evidence and is left alone. Holds whose edit is still in flight are kept
   *  unless `includePending`. A hold taken over with forceAcquire is kept
   *  until the file has actually been changed. `only` limits the pass to the
   *  holds that belong to the working tree the status was read from. */
  releaseCleanLocks(repoId: string, dirtyFiles: readonly string[], opts: { includePending?: boolean; asOf?: number; only?: (key: string) => boolean } = {}): string[] {
    const release: string[] = [];
    // Holds in the document, plus holds only this process still remembers
    // (cleared by teammates while we were unreachable, and due to be put
    // back by the next sweep unless they turn out to be finished).
    const keys = new Set<string>(this.mine.keys());
    for (const [key, raw] of this.locks) {
      if (readLock(raw)?.by === this.peerId) keys.add(key);
    }
    for (const key of keys) {
      const parts = splitFileKey(key);
      if (parts.repoId !== repoId) continue;
      if (opts.only && !opts.only(key)) continue;
      const mine = this.mine.get(key);
      if (mine && opts.asOf !== undefined && mine.touched > opts.asOf) continue;
      const dirty = dirtyCovers(dirtyFiles, parts.path);
      if (mine?.claimed) {
        if (dirty) mine.claimed = false;
        continue;
      }
      if (mine?.pending) {
        if (!opts.includePending) continue;
        // The turn is over, so whatever edit this was for is not in flight
        // any more. From here on it is an ordinary hold.
        mine.pending = false;
      }
      if (!dirty) release.push(key);
    }
    this.releaseLocks(release);
    return release;
  }

  /** Housekeeping, run on a timer: drop my expired locks and territory, put
   *  back holds of mine that were cleared while I was unreachable, and clear
   *  out entries left by peers who are gone for good. */
  sweep(): void {
    if (this.destroyed) return;
    this.presence.prune();
    const t = this.now();
    const online = this.onlinePeerIds();
    this.doc.transact(() => {
      for (const [key, raw] of this.locks) {
        if (raw === null) continue;
        const entry = readLock(raw);
        if (!entry) {
          this.locks.set(key, null);
          continue;
        }
        if (entry.by === this.peerId) {
          if (t - entry.at_ms > entry.ttl_ms) {
            this.locks.set(key, null);
            this.mine.delete(key);
          }
          continue;
        }
        if (online.has(entry.by)) {
          this.offlineSince.delete(entry.by);
          continue;
        }
        const since = this.offlineSince.get(entry.by) ?? t;
        this.offlineSince.set(entry.by, since);
        if (t - since > OFFLINE_LOCK_GRACE_MS) this.locks.set(key, null);
      }
      // Teammates clear a peer's holds once it has been unreachable for a
      // while. If that peer was me (a sleeping laptop, a long outage) and the
      // hold has not run out, it still stands: put it back, unless someone
      // has taken the file in the meantime.
      for (const [key, mine] of this.mine) {
        if (t - mine.at_ms > this.lockTtlMs) {
          this.mine.delete(key);
          continue;
        }
        const entry = readLock(this.locks.get(key));
        if (!entry) {
          this.locks.set(key, { by: this.peerId, at_ms: mine.at_ms, ttl_ms: this.lockTtlMs } satisfies LockEntry);
        } else if (entry.by !== this.peerId && this.lockIsActive(entry, t, online)) {
          this.mine.delete(key);
        }
      }
      const mineRaw = this.territories.get(this.peerId);
      if (mineRaw != null) {
        const mine = readTerritory(mineRaw);
        if (!mine || t - mine.at_ms > mine.ttl_ms) this.territories.set(this.peerId, null);
      }
    });
  }

  /** Is a teammate working in the very same directory as me (a second
   *  Claude Code window on this machine)? */
  hasSameTreePeerOnline(): boolean {
    const tree = this.selfRecord.git?.tree;
    if (!tree) return false;
    const online = this.onlinePeerIds();
    for (const [id, raw] of this.actors) {
      if (id === this.peerId || !online.has(id)) continue;
      if (readGit((raw as { git?: unknown } | null)?.git)?.tree === tree) return true;
    }
    return false;
  }

  // ---------- territory ----------

  claimTerritory(repoId: string, globs: string[], purpose: string, ttlMs = DEFAULT_TERRITORY_TTL_MS): { ok: true; territory: Territory } | { ok: false; retry_after_ms: number } {
    const t = this.now();
    const wait = TERRITORY_CLAIM_RATE_LIMIT_MS - (t - this.lastTerritoryClaimMs);
    if (this.lastTerritoryClaimMs > 0 && wait > 0) return { ok: false, retry_after_ms: wait };
    const s = this.scrub("territory.purpose", purpose, LIMITS.purpose);
    const territory: Territory = {
      repo_id: repoId,
      globs: cleanList(globs, LIMITS.globs, (v) => (typeof v === "string" ? normalizeGlob(v) : "") || null),
      purpose: s.text,
      at_ms: t,
      ttl_ms: ttlMs,
    };
    this.doc.transact(() => {
      this.territories.set(this.peerId, territory);
    });
    if (s.redactions > 0) this.updateSelf(() => s.redactions);
    this.lastTerritoryClaimMs = t;
    return { ok: true, territory };
  }

  releaseTerritory(): boolean {
    if (this.territories.get(this.peerId) == null) return false;
    this.doc.transact(() => this.territories.set(this.peerId, null));
    return true;
  }

  private activeTerritories(t: number, online: Set<string>): Map<string, Territory> {
    const out = new Map<string, Territory>();
    for (const [peer, raw] of this.territories) {
      const terr = readTerritory(raw);
      if (!terr) continue;
      const allowance = peer === this.peerId ? 0 : CLOCK_SKEW_ALLOWANCE_MS;
      if (t - terr.at_ms > terr.ttl_ms + allowance) continue;
      if (!online.has(peer)) continue;
      out.set(peer, terr);
    }
    return out;
  }

  // ---------- notes ----------

  addNote(text: string): { ok: true; note: Note } | { ok: false; retry_after_ms: number } | { ok: false; empty: true } {
    const t = this.now();
    const wait = NOTE_RATE_LIMIT_MS - (t - this.lastNoteMs);
    if (this.lastNoteMs > 0 && wait > 0) return { ok: false, retry_after_ms: wait };
    const s = this.scrub("note", text, LIMITS.note);
    if (!s.text) return { ok: false, empty: true };
    const note: Note = { id: `${t.toString(36)}${Math.random().toString(36).slice(2, 8)}`, from: this.peerId, name: this.name, text: s.text, at_ms: t };
    this.doc.transact(() => {
      this.notes.push([note]);
    });
    if (s.redactions > 0) this.updateSelf(() => s.redactions);
    this.lastNoteMs = t;
    return { ok: true, note };
  }

  // ---------- reading ----------

  /** peer id -> unique display label. Two people both called "alex" become
   *  "alex" and "alex-2" in a stable order. */
  private labels(): Map<string, string> {
    const records: ActorRecord[] = [];
    for (const [id, raw] of this.actors) {
      const rec = readActor(id, raw);
      if (rec) records.push(rec);
    }
    // People who are here keep the plain name. A departed "connor" only gets
    // a number if a live one is using the name.
    // "Here" includes a short absence, so two live people with one name do
    // not swap labels each time one of them drops for a moment.
    const online = this.onlinePeerIds();
    const t = this.now();
    const gone = (r: ActorRecord): number => (online.has(r.id) || (r.left_at_ms === 0 && t - (this.seenAt.get(r.id) ?? 0) < LABEL_HOLD_MS) ? 0 : 1);
    records.sort((a, b) => gone(a) - gone(b) || a.joined_at_ms - b.joined_at_ms || (a.id < b.id ? -1 : 1));
    const used = new Map<string, number>();
    const out = new Map<string, string>();
    for (const rec of records) {
      const n = (used.get(rec.name) ?? 0) + 1;
      used.set(rec.name, n);
      out.set(rec.id, n === 1 ? rec.name : `${rec.name}-${n}`);
    }
    return out;
  }

  view(): RoomView {
    const t = this.now();
    const online = this.onlinePeerIds();
    const labels = this.labels();
    const territories = this.activeTerritories(t, online);

    const locks: LockView[] = [];
    const lockKeysBy = new Map<string, string[]>();
    for (const [key, raw] of this.locks) {
      const entry = readLock(raw);
      if (!entry || !this.lockIsActive(entry, t, online)) continue;
      // The key itself is untrusted text. Only a key that survives cleaning
      // unchanged is shown or handed on, so nothing raw can ride along.
      const parts = splitFileKey(key);
      const path = cleanRelPath(parts.path);
      const repoId = refText(parts.repoId, LIMITS.repo);
      if (!path || !repoId || fileKey(repoId, path) !== key) continue;
      locks.push({
        key,
        repo_id: repoId,
        path,
        by: entry.by,
        by_label: labels.get(entry.by) ?? "unknown",
        mine: entry.by === this.peerId,
        at_ms: entry.at_ms,
        expires_in_ms: Math.max(0, entry.ttl_ms - (t - entry.at_ms)),
      });
      const list = lockKeysBy.get(entry.by) ?? [];
      list.push(key);
      lockKeysBy.set(entry.by, list);
    }
    locks.sort((a, b) => (a.by_label + a.path < b.by_label + b.path ? -1 : 1));

    const toView = (rec: ActorRecord): ActorView => ({
      ...rec,
      label: labels.get(rec.id) ?? rec.name,
      online: online.has(rec.id),
      is_me: rec.id === this.peerId,
      territory: territories.get(rec.id) ?? null,
      lock_keys: lockKeysBy.get(rec.id) ?? [],
      seen_ms: this.seenAt.get(rec.id) ?? t,
    });

    const me = toView(this.self());
    const teammates: ActorView[] = [];
    for (const [id, raw] of this.actors) {
      if (id === this.peerId) continue;
      const rec = readActor(id, raw);
      if (!rec) continue;
      const v = toView(rec);
      if (!v.online && t - v.seen_ms > OFFLINE_VISIBLE_MS) continue;
      teammates.push(v);
    }
    teammates.sort((a, b) => Number(b.online) - Number(a.online) || b.seen_ms - a.seen_ms);
    const shown = teammates.slice(0, LIMITS.actorsShown);

    const notes: NoteView[] = [];
    for (const raw of this.notes.toArray()) {
      const note = readNote(raw);
      if (!note || t - note.at_ms > NOTE_TTL_MS + CLOCK_SKEW_ALLOWANCE_MS) continue;
      notes.push({ ...note, label: labels.get(note.from) ?? (note.name || "unknown"), mine: note.from === this.peerId });
    }

    return {
      schema_version: SCHEMA_VERSION,
      room_code: this.roomCode,
      me,
      teammates: shown,
      online_count: shown.filter((a) => a.online).length,
      locks,
      notes: notes.slice(-LIMITS.notes),
      overlaps: this.computeOverlaps(me, shown),
    };
  }

  /** Where my uncommitted work collides with a teammate's. */
  private computeOverlaps(me: ActorView, teammates: ActorView[]): OverlapView[] {
    const out: OverlapView[] = [];
    const myGit = me.git;
    if (!myGit) return out;
    const myFiles = new Set<string>(myGit.dirty_files.filter((f) => !f.endsWith("/")));
    for (const f of me.recent_files) if (f.repo_id === myGit.repo_id) myFiles.add(f.path);
    for (const mate of teammates) {
      if (!mate.online) continue;
      // A second window in the same directory sees the same uncommitted
      // files I do. That is not an overlap.
      const sameTree = !!myGit.tree && mate.git?.tree === myGit.tree;
      if (!sameTree && mate.git && mate.git.repo_id === myGit.repo_id) {
        for (const f of myGit.dirty_files) {
          if (f.endsWith("/")) continue;
          if (dirtyCovers(mate.git.dirty_files, f)) {
            out.push({ kind: "dirty", repo_id: myGit.repo_id, path: f, teammate: mate.label, detail: mate.git.branch === myGit.branch ? "same branch" : mate.git.branch ? `on branch "${mate.git.branch}"` : "on a detached head" });
          }
        }
      }
      if (mate.territory && mate.territory.repo_id === myGit.repo_id) {
        for (const f of myFiles) {
          if (globsMatch(f, mate.territory.globs)) out.push({ kind: "territory", repo_id: myGit.repo_id, path: f, teammate: mate.label, detail: mate.territory.purpose });
        }
      }
    }
    return out.slice(0, 20);
  }

  /** Everything known about specific files, for the pre-edit check and the
   *  check_files tool. */
  inspectFiles(files: Array<{ repo_id: string; path: string }>): Array<{ repo_id: string; path: string; lock: HeldLock | null; dirty_by: Array<{ label: string; branch: string }>; territory_of: Array<{ label: string; purpose: string }> }> {
    const v = this.view();
    return files.map((f) => {
      const key = fileKey(f.repo_id, f.path);
      const lv = v.locks.find((l) => l.key === key && !l.mine);
      const holder = lv ? v.teammates.find((m) => m.id === lv.by) : undefined;
      const lock: HeldLock | null = lv ? { key, path: f.path, by: lv.by, by_label: lv.by_label, at_ms: lv.at_ms, branch: holder?.git?.branch ?? "" } : null;
      const dirty_by: Array<{ label: string; branch: string }> = [];
      const territory_of: Array<{ label: string; purpose: string }> = [];
      for (const mate of v.teammates) {
        if (!mate.online) continue;
        const sameTree = !!v.me.git?.tree && mate.git?.tree === v.me.git.tree;
        if (!sameTree && mate.git && mate.git.repo_id === f.repo_id && dirtyCovers(mate.git.dirty_files, f.path)) dirty_by.push({ label: mate.label, branch: mate.git.branch });
        if (mate.territory && mate.territory.repo_id === f.repo_id && globsMatch(f.path, mate.territory.globs)) territory_of.push({ label: mate.label, purpose: mate.territory.purpose });
      }
      return { repo_id: f.repo_id, path: f.path, lock, dirty_by, territory_of };
    });
  }

  // ---------- leaving ----------

  /** Release everything I hold and say goodbye. Peers see the change before
   *  the transport closes if the caller gives it a moment to flush. */
  leave(): void {
    if (this.destroyed) return;
    this.releaseAllMine();
    this.releaseTerritory();
    this.updateSelf((r) => {
      r.status = "idle";
      r.left_at_ms = this.now();
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.changeListeners.clear();
    try {
      this.doc.destroy();
    } catch {
      // ignore
    }
  }
}
