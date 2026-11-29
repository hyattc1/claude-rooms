// Plugin options. Claude Code exports each userConfig value to hook processes
// as CLAUDE_PLUGIN_OPTION_<KEY>. The MCP server gets the same names through
// the `env` block in plugin.json, and every hook call also forwards the
// values it sees, so the server stays current when a user edits the config
// mid-session.

export type LockMode = "enforce" | "ask" | "warn" | "off";

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface Config {
  /** Display name override. Empty means derive from git user.name. */
  actorName: string;
  sharePrompts: boolean;
  lockMode: LockMode;
  lockTtlMs: number;
  roomCodeWords: number;
  /** Extra ICE servers (normally TURN) appended to the default STUN list. */
  turnServers: IceServer[];
  /** Rendezvous servers. Empty means use the built-in defaults. */
  signaling: string[];
  /** Problems found while parsing, for the doctor to print. */
  warnings: string[];
}

export const OPTION_KEYS = [
  "ACTOR_NAME",
  "SHARE_PROMPTS",
  "LOCK_MODE",
  "LOCK_TTL_MINUTES",
  "ROOM_CODE_LENGTH",
  "TURN_SERVERS",
  "SIGNALING_SERVERS",
] as const;

export type OptionKey = (typeof OPTION_KEYS)[number];
export type RawOptions = Partial<Record<OptionKey, string>>;

export const DEFAULT_LOCK_TTL_MINUTES = 30;
export const ROOM_CODE_DEFAULT_WORDS = 4;
export const ROOM_CODE_MIN_WORDS = 3;
export const ROOM_CODE_MAX_WORDS = 8;

/** An option Claude Code left unset can arrive as an empty string or as the
 *  literal, unsubstituted `${user_config.key}` placeholder. Both mean unset. */
function clean(v: string | undefined): string {
  if (v == null) return "";
  const s = String(v).trim();
  if (!s || s.includes("${user_config.")) return "";
  return s;
}

function truthy(v: string): boolean {
  const s = v.toLowerCase();
  return s === "true" || s === "1" || s === "yes" || s === "on";
}

/** Collect the option env vars from a process environment. */
export function rawOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): RawOptions {
  const out: RawOptions = {};
  for (const key of OPTION_KEYS) {
    const v = clean(env[`CLAUDE_PLUGIN_OPTION_${key}`]);
    if (v) out[key] = v;
  }
  return out;
}

function parseIceServers(raw: string, warnings: string[]): IceServer[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnings.push("turn_servers is not valid JSON and was ignored.");
    return [];
  }
  if (!Array.isArray(parsed)) {
    warnings.push("turn_servers must be a JSON array and was ignored.");
    return [];
  }
  const out: IceServer[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const urls = e.urls ?? e.url;
    const okUrl = (u: unknown): u is string => typeof u === "string" && /^(stun|stuns|turn|turns):/i.test(u);
    if (!(okUrl(urls) || (Array.isArray(urls) && urls.length > 0 && urls.every(okUrl)))) continue;
    const server: IceServer = { urls: urls as string | string[] };
    if (typeof e.username === "string") server.username = e.username;
    if (typeof e.credential === "string") server.credential = e.credential;
    out.push(server);
  }
  if (out.length === 0) warnings.push("turn_servers contained no usable stun:/turn: entries and was ignored.");
  return out;
}

function parseSignaling(raw: string, warnings: string[]): string[] {
  if (!raw) return [];
  let list: unknown;
  if (raw.startsWith("[")) {
    try {
      list = JSON.parse(raw);
    } catch {
      warnings.push("signaling_servers is not valid JSON and was ignored.");
      return [];
    }
  } else {
    // Also accept a plain comma or space separated list, which is easier to
    // type into the config dialog than JSON.
    list = raw.split(/[\s,]+/).filter(Boolean);
  }
  if (!Array.isArray(list)) {
    warnings.push("signaling_servers must be a list of URLs and was ignored.");
    return [];
  }
  const out: string[] = [];
  for (const u of list) {
    if (typeof u === "string" && /^(nostr\+)?wss?:\/\/[^\s]+$/i.test(u.trim())) out.push(u.trim());
    else warnings.push(`signaling_servers entry ignored (expected ws://, wss:// or nostr+wss://): ${String(u).slice(0, 80)}`);
  }
  return [...new Set(out)];
}

export function parseConfig(raw: RawOptions = {}): Config {
  const warnings: string[] = [];
  const get = (k: OptionKey): string => clean(raw[k]);

  let lockMode: LockMode = "enforce";
  const mode = get("LOCK_MODE").toLowerCase();
  if (mode === "enforce" || mode === "ask" || mode === "warn" || mode === "off") lockMode = mode;
  else if (mode) warnings.push(`lock_mode "${mode}" is not one of enforce, ask, warn, off. Using enforce.`);

  let ttlMinutes = DEFAULT_LOCK_TTL_MINUTES;
  const ttlRaw = get("LOCK_TTL_MINUTES");
  if (ttlRaw) {
    const n = Number(ttlRaw);
    if (Number.isFinite(n) && n >= 1 && n <= 24 * 60) ttlMinutes = n;
    else warnings.push(`lock_ttl_minutes "${ttlRaw}" is out of range (1 to 1440). Using ${DEFAULT_LOCK_TTL_MINUTES}.`);
  }

  let words = ROOM_CODE_DEFAULT_WORDS;
  const wordsRaw = get("ROOM_CODE_LENGTH");
  if (wordsRaw) {
    const n = Number(wordsRaw);
    if (Number.isInteger(n) && n >= ROOM_CODE_MIN_WORDS && n <= ROOM_CODE_MAX_WORDS) words = n;
    else warnings.push(`room_code_length "${wordsRaw}" is out of range (${ROOM_CODE_MIN_WORDS} to ${ROOM_CODE_MAX_WORDS}). Using ${ROOM_CODE_DEFAULT_WORDS}.`);
  }

  return {
    actorName: get("ACTOR_NAME"),
    sharePrompts: truthy(get("SHARE_PROMPTS")),
    lockMode,
    lockTtlMs: Math.round(ttlMinutes * 60 * 1000),
    roomCodeWords: words,
    turnServers: parseIceServers(get("TURN_SERVERS"), warnings),
    signaling: parseSignaling(get("SIGNALING_SERVERS"), warnings),
    warnings,
  };
}

/** Later sources win, but only for keys they actually set. */
export function mergeRawOptions(...sources: Array<RawOptions | undefined>): RawOptions {
  const out: RawOptions = {};
  for (const src of sources) {
    if (!src) continue;
    for (const key of OPTION_KEYS) {
      const v = clean(src[key]);
      if (v) out[key] = v;
    }
  }
  return out;
}
