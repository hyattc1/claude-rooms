// Best-effort secret scrubbing. Runs on the writer's side, before any
// free-form string (focus, plan summary, prompt preview, commit subject,
// note, territory purpose) enters the shared document, so a redacted value
// never leaves this machine.
//
// Constraints:
//   - Pure and synchronous. The caller does the audit logging.
//   - Pattern based. Specific patterns run before generic ones, and generic
//     ones exclude what the specific ones already claimed.
//   - Every quantifier is bounded and the input is capped, so no pattern can
//     backtrack for long on hostile input.

export interface ScrubResult {
  scrubbed: string;
  redactedCount: number;
  /** Pattern name -> hits, for the audit log. Never the matched text. */
  redactionsByPattern: Record<string, number>;
}

export const SCRUB_MAX_INPUT_BYTES = 8 * 1024;
const TRUNCATION_MARKER = "[truncated-by-claude-rooms]";
const REDACTED = "[redacted]";

interface PatternSpec {
  name: string;
  regex: RegExp;
  /** Replacement for patterns that keep part of the match. Receives the
   *  capture groups. Without it the whole match becomes "[redacted]". */
  replace?: (...groups: string[]) => string;
}

// Order matters: specific before generic.
const PATTERNS: readonly PatternSpec[] = Object.freeze([
  {
    name: "pem-private-key",
    regex: /-----BEGIN[ A-Z]{0,30}PRIVATE KEY-----[\s\S]{1,4096}?-----END[ A-Z]{0,30}PRIVATE KEY-----/g,
  },
  // A key block cut off by a length cap still starts with the header.
  { name: "pem-private-key-header", regex: /-----BEGIN[ A-Z]{0,30}PRIVATE KEY-----[A-Za-z0-9+/=\s]{0,4096}/g },
  { name: "jwt", regex: /eyJ[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{10,4000}\.[A-Za-z0-9_-]{10,2000}/g },
  { name: "anthropic-api-key", regex: /sk-ant-[A-Za-z0-9_-]{20,200}/g },
  { name: "stripe-key", regex: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,200}/g },
  { name: "openai-or-generic-sk", regex: /sk-(?!ant-)[A-Za-z0-9_-]{20,200}/g },
  { name: "github-pat-classic", regex: /ghp_[A-Za-z0-9]{36,255}/g },
  { name: "github-oauth", regex: /gho_[A-Za-z0-9]{36,255}/g },
  { name: "github-server", regex: /gh[sur]_[A-Za-z0-9]{36,255}/g },
  { name: "github-pat-fine", regex: /github_pat_[A-Za-z0-9_]{20,255}/g },
  { name: "gitlab-pat", regex: /\bglpat-[A-Za-z0-9_-]{20,255}/g },
  { name: "aws-access-key-id", regex: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { name: "google-api-key", regex: /\bAIza[A-Za-z0-9_-]{35}\b/g },
  { name: "slack-bot", regex: /xoxb-[A-Za-z0-9-]{10,255}/g },
  { name: "slack-user", regex: /xoxp-[A-Za-z0-9-]{10,255}/g },
  { name: "slack-other", regex: /\bxox[aers]-[A-Za-z0-9-]{10,255}|\bxapp-[A-Za-z0-9-]{10,255}/g },
  { name: "npm-token", regex: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { name: "huggingface-token", regex: /\bhf_[A-Za-z0-9]{30,255}\b/g },
  { name: "sendgrid-key", regex: /\bSG\.[A-Za-z0-9_-]{16,64}\.[A-Za-z0-9_-]{16,128}/g },
  // scheme://user:password@host for any scheme. Keeps the URL readable and
  // blanks only the password.
  {
    name: "url-embedded-credentials",
    regex: /\b([a-z][a-z0-9+.-]{1,20}):\/\/([A-Za-z0-9._~%-]{1,100}):([^@\s/]{4,300})@/g,
    replace: (scheme, user) => `${scheme}://${user}:${REDACTED}@`,
  },
  {
    name: "bearer-token",
    regex: /\b(Bearer|Basic)\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{20,2000}/gi,
    replace: (kind) => `${kind} ${REDACTED}`,
  },
  // ENV_STYLE_NAME=value where the name says it is a secret. Any value of 8+
  // characters goes.
  {
    name: "env-secret-assignment",
    regex:
      /\b([A-Z0-9_]{0,40}(?:PASSWORD|PASSWD|SECRET|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|TOKEN)[A-Z0-9_]{0,20})=(["']?)(?!\[redacted\])([^\s"'`]{8,300})\2/g,
    replace: (name, quote) => `${name}=${quote}${REDACTED}${quote}`,
  },
  // "password: hunter2hunter2" in prose. To leave sentences like
  // "token: refreshing" alone, the value must mix letters and digits and be
  // one unbroken run of 10+ characters.
  {
    name: "secret-assignment",
    regex:
      /\b((?:password|passwd|secret|api[ _-]?key|access[ _-]?key|auth[ _-]?token|client[ _-]?secret|token)\s{0,2}(?:is|=|:)\s{0,2})(["']?)(?!\[redacted\])(?=[^\s"'`,;]{0,300}\d)(?=[^\s"'`,;]{0,300}[A-Za-z])([^\s"'`,;]{10,300})\2/gi,
    replace: (lead, quote) => `${lead}${quote}${REDACTED}${quote}`,
  },
]);

function applyOne(text: string, spec: PatternSpec, byPattern: Record<string, number>): string {
  let hits = 0;
  const out = text.replace(spec.regex, (_match: string, ...rest: unknown[]) => {
    hits += 1;
    if (!spec.replace) return REDACTED;
    // replace() passes the capture groups, then the numeric offset.
    const offsetAt = rest.findIndex((x) => typeof x === "number");
    const groups = rest.slice(0, offsetAt === -1 ? rest.length : offsetAt).map((g) => (typeof g === "string" ? g : ""));
    return spec.replace(...groups);
  });
  if (hits > 0) byPattern[spec.name] = (byPattern[spec.name] ?? 0) + hits;
  return out;
}

/** Replace likely credentials in `text`. Inputs over the cap are truncated
 *  first, with a visible marker. */
export function scrubSecrets(text: string | null | undefined): ScrubResult {
  if (text == null || text === "") {
    return { scrubbed: "", redactedCount: 0, redactionsByPattern: {} };
  }
  let cur = text.length > SCRUB_MAX_INPUT_BYTES ? text.slice(0, SCRUB_MAX_INPUT_BYTES) + TRUNCATION_MARKER : text;
  const byPattern: Record<string, number> = {};
  for (const spec of PATTERNS) cur = applyOne(cur, spec, byPattern);
  const redactedCount = Object.values(byPattern).reduce((a, b) => a + b, 0);
  return { scrubbed: cur, redactedCount, redactionsByPattern: byPattern };
}

export const PATTERN_NAMES: readonly string[] = Object.freeze(PATTERNS.map((p) => p.name));
