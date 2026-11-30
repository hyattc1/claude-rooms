// What changed in the room since this agent was last told. The session-start
// context is a full picture; after that the agent gets short deltas, and
// only when there is something to say. Between turns that means anything a
// teammate changed. In the middle of a turn it means only what could change
// what the agent should do next.

import { UNTRUSTED_NOTE } from "./format.ts";
import type { ActorView, RoomView } from "./room.ts";
import { shortenPath } from "./sanitize.ts";

export interface DigestItem {
  /** Urgent items are worth interrupting a turn for. */
  urgent: boolean;
  text: string;
}

function q(text: string): string {
  return `"${text.replace(/"/g, "'")}"`;
}

function territoryKey(a: ActorView): string {
  return a.territory ? `${a.territory.repo_id}|${a.territory.globs.join(",")}|${a.territory.purpose}` : "";
}

/** Files I care about: what I have uncommitted or touched recently. */
function myFiles(view: RoomView): Set<string> {
  const out = new Set<string>();
  const repo = view.me.git?.repo_id;
  if (!repo) return out;
  // With another session in this very directory, an uncommitted file may be
  // theirs. Only what this session edited itself counts as mine then.
  const tree = view.me.git?.tree;
  const shared = !!tree && view.teammates.some((m) => m.online && m.git?.tree === tree);
  if (!shared) for (const f of view.me.git?.dirty_files ?? []) out.add(`${repo}#${f}`);
  for (const f of view.me.recent_files) out.add(`${f.repo_id}#${f.path}`);
  return out;
}

export function diffViews(prev: RoomView | null, cur: RoomView): DigestItem[] {
  const items: DigestItem[] = [];
  if (!prev) return items;
  const before = new Map(prev.teammates.map((m) => [m.id, m]));
  const mine = myFiles(cur);

  for (const mate of cur.teammates) {
    const was = before.get(mate.id);
    const where = mate.git ? ` (${mate.git.repo} on ${mate.git.branch ? q(mate.git.branch) : "a detached head"})` : "";
    if (mate.online && !was?.online) {
      items.push({ urgent: false, text: `${mate.label} joined the room${where}.` });
      if (mate.focus) items.push({ urgent: false, text: `${mate.label} is working on ${q(mate.focus)}.` });
      continue;
    }
    if (!mate.online && was?.online) {
      items.push({ urgent: false, text: `${mate.label} ${mate.left_at_ms > 0 ? "left the room" : "went offline"}. Files they held are free.` });
      continue;
    }
    if (!mate.online || !was) continue;
    if (mate.focus && mate.focus !== was.focus) items.push({ urgent: false, text: `${mate.label} is now working on ${q(mate.focus)}.` });
    if (mate.git && was.git && mate.git.branch !== was.git.branch && mate.git.repo_id === was.git.repo_id) {
      items.push({ urgent: false, text: `${mate.label} switched to ${mate.git.branch ? `branch ${q(mate.git.branch)}` : "a detached head"}.` });
    }
    if (mate.git && was.git && mate.git.head !== was.git.head && mate.git.branch === was.git.branch && mate.git.recent_commits[0] && mate.git.recent_commits[0] !== was.git.recent_commits[0]) {
      const sameBranch = cur.me.git?.repo_id === mate.git.repo_id && cur.me.git?.branch === mate.git.branch;
      items.push({ urgent: false, text: `${mate.label} committed ${q(mate.git.recent_commits[0])}${sameBranch ? " on your branch" : ""}.` });
    }
    const planNow = mate.plan?.summary ? `${mate.plan.summary}|${mate.plan.steps_done}/${mate.plan.steps_total}` : "";
    const planWas = was.plan?.summary ? `${was.plan.summary}|${was.plan.steps_done}/${was.plan.steps_total}` : "";
    if (planNow && planNow !== planWas && mate.plan) {
      items.push({ urgent: false, text: `${mate.label}'s plan: ${q(mate.plan.summary)} (${mate.plan.steps_done}/${mate.plan.steps_total} steps done).` });
    }
    const terrNow = territoryKey(mate);
    if (terrNow !== territoryKey(was)) {
      if (mate.territory) items.push({ urgent: false, text: `${mate.label} claimed ${mate.territory.globs.join(", ")}${mate.territory.purpose ? ` for ${q(mate.territory.purpose)}` : ""}.` });
      else items.push({ urgent: false, text: `${mate.label} released their territory.` });
    }
  }
  for (const [id, was] of before) {
    if (was.online && !cur.teammates.some((m) => m.id === id)) items.push({ urgent: false, text: `${was.label} is no longer in the room.` });
  }

  // Locks teammates took on files I am involved with, and locks I lost.
  const prevLocks = new Map(prev.locks.map((l) => [l.key, l]));
  for (const lock of cur.locks) {
    if (lock.mine) continue;
    const was = prevLocks.get(lock.key);
    if (was?.mine) {
      items.push({ urgent: true, text: `${lock.by_label} took over ${shortenPath(lock.path)}, which you were editing. Do not edit it again without checking with the user.` });
    } else if (!was && mine.has(lock.key)) {
      items.push({ urgent: true, text: `${lock.by_label} started editing ${shortenPath(lock.path)}, which you have touched.` });
    }
  }

  const prevOverlaps = new Set(prev.overlaps.map((o) => `${o.kind}|${o.path}|${o.teammate}`));
  for (const o of cur.overlaps) {
    if (prevOverlaps.has(`${o.kind}|${o.path}|${o.teammate}`)) continue;
    if (o.kind === "dirty") items.push({ urgent: true, text: `You and ${o.teammate} now both have uncommitted changes to ${shortenPath(o.path)} (${o.detail}). This will conflict unless one of you coordinates. Tell the user.` });
    else items.push({ urgent: false, text: `${shortenPath(o.path)}, which you changed, is inside ${o.teammate}'s territory${o.detail ? ` for ${q(o.detail)}` : ""}.` });
  }

  const seenNotes = new Set(prev.notes.map((n) => n.id));
  for (const note of cur.notes) {
    if (note.mine || seenNotes.has(note.id)) continue;
    items.push({ urgent: true, text: `Note from ${note.label}: ${q(note.text)}` });
  }
  return items;
}

const MAX_ITEMS = 12;

export function formatDigest(items: DigestItem[], opts: { midTurn: boolean }): string {
  if (items.length === 0) return "";
  const shown = items.slice(0, MAX_ITEMS);
  const head = opts.midTurn ? "claude-rooms update (arrived while you were working)." : "claude-rooms update since your last turn.";
  const lines = [`${head} ${UNTRUSTED_NOTE}`, ...shown.map((i) => `- ${i.text}`)];
  if (items.length > shown.length) lines.push(`- and ${items.length - shown.length} more changes. Call read_room_state for the full picture.`);
  return lines.join("\n");
}
