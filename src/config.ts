// Plugin options. Claude Code exports each userConfig value to hook processes
// as CLAUDE_PLUGIN_OPTION_<KEY>. The MCP server gets the same names through
// the `env` block in plugin.json, and every hook call also forwards the
// values it sees, so the server stays current when a user edits the config
// mid-session.

export type LockMode = "enforce" | "ask" | "warn" | "off";

export interface Config {
  /** Display name override. Empty means derive from git user.name. */
  actorName: string;
  sharePrompts: boolean;
  lockMode: LockMode;
  lockTtlMs: number;
  roomCodeWords: number;
  /** Relay URLs. Empty means use the built-in public defaults. */
  relays: string[];
  /** Wake an idle agent when something urgent arrives from a teammate. */
  wakeWhenIdle: boolean;
  /** Problems found while parsing, for the doctor to print. */
  warnings: string[];
}

export const OPTION_KEYS = ["ACTOR_NAME", "SHARE_PROMPTS", "LOCK_MODE", "LOCK_TTL_MINUTES", "ROOM_CODE_LENGTH", "RELAYS", "WAKE_WHEN_IDLE"] as const;

export type OptionKey = (typeof OPTION_KEYS)[number];
export type RawOptions = Partial<Record<OptionKey, string>>;

export const DEFAULT_LOCK_TTL_MINUTES = 30;
export const ROOM_CODE_DEFAULT_WORDS = 4;
export const ROOM_CODE_MIN_WORDS = 3;
export const ROOM_CODE_MAX_WORDS = 8;
export const MAX_RELAYS = 6;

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

function parseRelays(raw: string, warnings: string[]): string[] {
  if (!raw) return [];
  let list: unknown;
  if (raw.startsWith("[")) {
    try {
      list = JSON.parse(raw);
    } catch {
      warnings.push("relays is not valid JSON and was ignored. A comma separated list of wss:// URLs also works.");
      return [];
    }
  } else {
    list = raw.split(/[\s,]+/).filter(Boolean);
  }
  if (!Array.isArray(list)) {
    warnings.push("relays must be a list of wss:// URLs and was ignored.");
    return [];
  }
  const out: string[] = [];
  for (const u of list) {
    const s = typeof u === "string" ? u.trim().replace(/\/+$/, "") : "";
    let ok = false;
    try {
      const parsed = new URL(s);
      ok = (parsed.protocol === "wss:" || parsed.protocol === "ws:") && !!parsed.hostname && !parsed.username && !parsed.password;
    } catch {
      ok = false;
    }
    if (ok) out.push(s);
    else warnings.push(`relays entry ignored (expected a wss:// URL without credentials): ${String(u).slice(0, 80)}`);
  }
  const unique = [...new Set(out)];
  if (unique.length > MAX_RELAYS) warnings.push(`relays lists ${unique.length} servers. Only the first ${MAX_RELAYS} are used.`);
  return unique.slice(0, MAX_RELAYS);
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
    relays: parseRelays(get("RELAYS"), warnings),
    wakeWhenIdle: truthy(get("WAKE_WHEN_IDLE")),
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
