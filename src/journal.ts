/**
 * The trading journal: your accounts, and one record per calendar day of what
 * each account held in cash and in coins, what the callouts paid that day, and
 * a note about it.
 *
 * Storage deliberately differs from report.ts and callouts.ts. Those are logs,
 * so they append. A journal day is edited over and over as the numbers firm up
 * — you type a balance, correct it, add the payout at four o'clock — so an
 * append-only file would be mostly superseded lines. This is a single small
 * document, read, patched and written back whole, via a temp file and a rename
 * so a crash mid-write cannot leave a half-written journal behind.
 *
 * It lives under STATE_DIR, which is gitignored: these are real balances.
 */
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";

const DIR = process.env.STATE_DIR ?? "state";
const FILE = `${DIR}/journal.json`;

export interface JournalAccount {
  id: string;
  name: string;
  /** Index into the page's fixed colour palette. */
  color: number;
  /** "mono" for initials, otherwise an icon name the page knows. */
  glyph: string;
  /** Asset id, only ever set when the page runs inside an artifact. */
  photo: string;
  order: number;
}

/** One account's figures on one day. Absent means never typed, which is not zero. */
export interface DayCell { usd?: number; coins?: number }

export interface JournalDay {
  date: string;
  bal: Record<string, DayCell>;
  rewards?: number;
  note?: string;
}

export interface Journal {
  accounts: JournalAccount[];
  days: Record<string, JournalDay>;
}

const EMPTY: Journal = { accounts: [], days: {} };

const isDate = (s: unknown): s is string =>
  typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Finite numbers only: NaN or Infinity in a balance would poison every total. */
function money(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

function text(v: unknown, max: number): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}

/**
 * Everything read off disk is re-checked rather than trusted. The file is
 * hand-editable and survives upgrades, so a stray shape should degrade to a
 * missing field, never to a crash on load.
 */
function clean(raw: unknown): Journal {
  if (!raw || typeof raw !== "object") return { ...EMPTY };
  const r = raw as Record<string, unknown>;
  const accounts: JournalAccount[] = Array.isArray(r.accounts)
    ? r.accounts.flatMap((a) => {
        if (!a || typeof a !== "object") return [];
        const x = a as Record<string, unknown>;
        if (typeof x.id !== "string" || !x.id) return [];
        return [{
          id: x.id,
          name: text(x.name, 40) || "Account",
          color: Number(x.color) || 0,
          glyph: text(x.glyph, 20) || "mono",
          photo: text(x.photo, 200),
          order: Number(x.order) || 0,
        }];
      })
    : [];

  const days: Record<string, JournalDay> = {};
  if (r.days && typeof r.days === "object") {
    for (const [k, v] of Object.entries(r.days as Record<string, unknown>)) {
      if (!isDate(k) || !v || typeof v !== "object") continue;
      const d = v as Record<string, unknown>;
      const bal: Record<string, DayCell> = {};
      if (d.bal && typeof d.bal === "object") {
        for (const [id, cell] of Object.entries(d.bal as Record<string, unknown>)) {
          if (!cell || typeof cell !== "object") continue;
          const c = cell as Record<string, unknown>;
          const usd = money(c.usd), coins = money(c.coins);
          const out: DayCell = {};
          if (usd !== undefined) out.usd = usd;
          if (coins !== undefined) out.coins = coins;
          if (Object.keys(out).length) bal[id] = out;
        }
      }
      const day: JournalDay = { date: k, bal };
      const rewards = money(d.rewards);
      if (rewards !== undefined) day.rewards = rewards;
      const note = text(d.note, 400);
      if (note) day.note = note;
      days[k] = day;
    }
  }
  accounts.sort((a, b) => a.order - b.order);
  return { accounts, days };
}

export function loadJournal(): Journal {
  if (!existsSync(FILE)) return { ...EMPTY, accounts: [], days: {} };
  try {
    return clean(JSON.parse(readFileSync(FILE, "utf8")));
  } catch {
    // A corrupt file reads as empty rather than taking the server down with it.
    return { accounts: [], days: {} };
  }
}

/** Written to a sibling temp file first, so a crash can't truncate the journal. */
function save(j: Journal): void {
  mkdirSync(DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(j, null, 2));
  renameSync(tmp, FILE);
}

export function putAccount(id: string, body: Record<string, unknown>): JournalAccount {
  const j = loadJournal();
  const next: JournalAccount = {
    id,
    name: text(body.name, 40) || "Account",
    color: Number(body.color) || 0,
    glyph: text(body.glyph, 20) || "mono",
    photo: text(body.photo, 200),
    order: Number(body.order) || 0,
  };
  const at = j.accounts.findIndex((a) => a.id === id);
  if (at >= 0) j.accounts[at] = next;
  else j.accounts.push(next);
  j.accounts.sort((a, b) => a.order - b.order);
  save(j);
  return next;
}

/**
 * Removing an account leaves its figures behind on each day rather than
 * rewriting history: the page only ever shows accounts that still exist, and
 * keeping the rows means an accidental delete is recoverable by re-adding the
 * account with the same id.
 */
export function removeAccount(id: string): boolean {
  const j = loadJournal();
  const before = j.accounts.length;
  j.accounts = j.accounts.filter((a) => a.id !== id);
  if (j.accounts.length === before) return false;
  save(j);
  return true;
}

export function putDay(date: string, body: Record<string, unknown>): JournalDay | null {
  if (!isDate(date)) return null;
  const j = loadJournal();
  const cleaned = clean({ accounts: [], days: { [date]: { ...body, date } } });
  const day = cleaned.days[date];
  if (!day) return null;
  // A day with nothing in it is removed rather than stored as an empty husk,
  // so "days recorded" stays honest.
  const empty = !Object.keys(day.bal).length && day.rewards === undefined && !day.note;
  if (empty) delete j.days[date];
  else j.days[date] = day;
  save(j);
  return day;
}
