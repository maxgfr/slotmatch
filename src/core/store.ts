import { toDate, validAbsence } from "./calendar";
import { isValidTimeZone, localParts, zonedTime } from "./expand";
import {
  EARLIEST,
  LATEST,
  type Absence,
  type AvailabilityException,
  type BusyEvent,
  type Meeting,
  type Ms,
  type Person,
  type WeeklyBlock,
} from "./model";

export const STATE_VERSION = 1;
export const STORAGE_KEY = "slotmatch:v1";

export interface Settings {
  /** Zone used to display results and for day windows. */
  timeZone: string;
  /** Visible hours in grids, minutes since midnight. */
  dayStartMin: number;
  dayEndMin: number;
  defaultDurationMin: number;
}

export interface AppState {
  version: typeof STATE_VERSION;
  people: Person[];
  meetings: Meeting[];
  settings: Settings;
}

export function defaultSettings(timeZone = "UTC"): Settings {
  return { timeZone: isValidTimeZone(timeZone) ? timeZone : "UTC", dayStartMin: 7 * 60, dayEndMin: 20 * 60, defaultDurationMin: 45 };
}

export function emptyState(timeZone = "UTC"): AppState {
  return { version: STATE_VERSION, people: [], meetings: [], settings: defaultSettings(timeZone) };
}

export function newId(): string {
  return crypto.randomUUID();
}

/* ---------- validation ---------- */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isMs = (v: unknown): v is Ms => isNum(v) && v >= EARLIEST && v <= LATEST;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function block(v: unknown): WeeklyBlock | null {
  if (!isObj(v) || !isNum(v.day) || !isNum(v.startMin) || !isNum(v.endMin)) return null;
  if (v.day < 0 || v.day > 6 || v.startMin < 0 || v.endMin > 1440 || v.endMin <= v.startMin) return null;
  return {
    day: Math.floor(v.day) as WeeklyBlock["day"],
    startMin: v.startMin,
    endMin: v.endMin,
    level: v.level === "preferred" ? "preferred" : "available",
  };
}

function exception(v: unknown): AvailabilityException | null {
  if (!isObj(v) || !isMs(v.start) || !isMs(v.end) || v.end <= v.start) return null;
  const kind = v.kind === "busy" || v.kind === "preferred" ? v.kind : "available";
  return { id: isStr(v.id) ? v.id : newId(), start: v.start, end: v.end, kind, ...(isStr(v.note) ? { note: v.note } : {}) };
}

function busyEvent(v: unknown): BusyEvent | null {
  if (!isObj(v) || !isMs(v.start) || !isMs(v.end) || v.end <= v.start) return null;
  return { start: v.start, end: v.end, ...(isStr(v.title) ? { title: v.title } : {}) };
}

function absence(v: unknown): Absence | null {
  if (!isObj(v) || !isStr(v.from) || !isStr(v.to)) return null;
  const a: Absence = {
    id: isStr(v.id) ? v.id : newId(),
    kind: v.kind === "vacation" || v.kind === "sick" ? v.kind : "other",
    from: v.from,
    to: v.to,
    ...(v.fromPm === true ? { fromPm: true } : {}),
    ...(v.toAm === true ? { toAm: true } : {}),
    ...(isStr(v.note) && v.note ? { note: v.note } : {}),
  };
  return validAbsence(a) ? a : null;
}

const present = <T>(x: T | null): x is T => x !== null;

function person(v: unknown): Person | null {
  if (!isObj(v) || !isStr(v.id) || !isStr(v.name)) return null;
  return {
    id: v.id,
    name: v.name,
    ...(isStr(v.email) && v.email ? { email: v.email } : {}),
    kind: v.kind === "external" ? "external" : "member",
    tags: [...new Set(arr(v.tags).filter(isStr))],
    timeZone: isStr(v.timeZone) && isValidTimeZone(v.timeZone) ? v.timeZone : "UTC",
    weekly: arr(v.weekly).map(block).filter(present),
    exceptions: arr(v.exceptions).map(exception).filter(present),
    busy: arr(v.busy).map(busyEvent).filter(present),
    absences: arr(v.absences).map(absence).filter(present),
  };
}

function meeting(v: unknown): Meeting | null {
  if (!isObj(v) || !isStr(v.id) || !isMs(v.start) || !isMs(v.end) || v.end <= v.start) return null;
  return {
    id: v.id,
    title: isStr(v.title) ? v.title : "",
    start: v.start,
    end: v.end,
    attendeeIds: arr(v.attendeeIds).filter(isStr),
    createdAt: isNum(v.createdAt) ? v.createdAt : 0,
  };
}

function settings(v: unknown, fallback: Settings): Settings {
  if (!isObj(v)) return fallback;
  const minutes = (x: unknown, d: number) => (isNum(x) && x >= 0 && x <= 1440 ? x : d);
  const dayStartMin = minutes(v.dayStartMin, fallback.dayStartMin);
  const dayEndMin = minutes(v.dayEndMin, fallback.dayEndMin);
  return {
    timeZone: isStr(v.timeZone) && isValidTimeZone(v.timeZone) ? v.timeZone : fallback.timeZone,
    dayStartMin: dayEndMin > dayStartMin ? dayStartMin : fallback.dayStartMin,
    dayEndMin: dayEndMin > dayStartMin ? dayEndMin : fallback.dayEndMin,
    defaultDurationMin: isNum(v.defaultDurationMin) && v.defaultDurationMin > 0 ? v.defaultDurationMin : fallback.defaultDurationMin,
  };
}

/**
 * Bring any stored shape up to the current version, dropping what cannot be
 * read. Returns null when the input is not slotmatch data at all.
 *
 * - v0 (no `version`): `{ people, meetings }` without settings.
 * - v1: current. `absences` was added later and defaults to none.
 */
export function migrate(raw: unknown, fallbackTz = "UTC"): AppState | null {
  if (!isObj(raw)) return null;
  const version = raw.version ?? 0;
  if (version !== 0 && version !== 1) return null;
  if (!Array.isArray(raw.people)) return null;
  const people = raw.people.map(person).filter(present);
  const ids = new Set<string>();
  const unique = people.filter((p) => !ids.has(p.id) && ids.add(p.id));
  return {
    version: STATE_VERSION,
    people: unique,
    meetings: arr(raw.meetings).map(meeting).filter(present),
    settings: settings(version === 1 ? raw.settings : undefined, defaultSettings(fallbackTz)),
  };
}

/* ---------- storage ---------- */

export function load(storage: Pick<Storage, "getItem">, fallbackTz = "UTC"): AppState {
  try {
    const text = storage.getItem(STORAGE_KEY);
    if (!text) return emptyState(fallbackTz);
    return migrate(JSON.parse(text), fallbackTz) ?? emptyState(fallbackTz);
  } catch {
    return emptyState(fallbackTz);
  }
}

export const UNREADABLE_KEY = `${STORAGE_KEY}:unreadable`;

/** Whether reading left entries out: a person, a meeting, or something inside a person. */
function leftOut(raw: unknown, read: AppState): boolean {
  if (!isObj(raw)) return false;
  if (arr(raw.people).length > read.people.length || arr(raw.meetings).length > read.meetings.length) return true;
  return arr(raw.people).some((p, i) =>
    (["weekly", "exceptions", "busy", "absences"] as const).some((k) => isObj(p) && arr(p[k]).length > (read.people[i]?.[k].length ?? 0)),
  );
}

/**
 * If the stored value exists but cannot be read (damaged, or written by a newer
 * version), entirely or in part, copy it aside before the app saves over it.
 * Returns true when a copy was made, null when one is needed but the browser
 * refuses it: the stored value is then the only one and must stay as it is.
 */
export function preserveUnreadable(storage: Pick<Storage, "getItem" | "setItem">): boolean | null {
  let text: string | null;
  try {
    text = storage.getItem(STORAGE_KEY);
  } catch {
    return false;
  }
  if (!text) return false;
  try {
    const raw: unknown = JSON.parse(text);
    const read = migrate(raw);
    if (read !== null && !leftOut(raw, read)) return false;
  } catch {
    // Not JSON: copied like the rest.
  }
  try {
    storage.setItem(UNREADABLE_KEY, text);
    return true;
  } catch {
    return null;
  }
}

/** Returns false when the browser refuses to store (quota, private mode…) or damaged data has no copy yet. */
export function save(state: AppState, storage: Pick<Storage, "getItem" | "setItem">): boolean {
  if (preserveUnreadable(storage) === null) return false;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

type KeyStorage = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;

/**
 * Take out what is kept beside the saved data: the forms and unfinished edits
 * of this tab, and the copy of what could not be read. Returns how to put it back.
 */
export function dropKept(session: KeyStorage | null, local: KeyStorage | null): () => void {
  const back: (() => void)[] = [];
  const drop = (storage: KeyStorage, key: string) => {
    const text = storage.getItem(key);
    if (text === null) return;
    storage.removeItem(key);
    back.unshift(() => storage.setItem(key, text));
  };
  if (session) {
    const keys = Array.from({ length: session.length }, (_, i) => session.key(i));
    for (const key of keys) if (key?.startsWith("slotmatch:")) drop(session, key);
  }
  // The stored value itself: were it damaged, the next save would copy it aside again.
  if (local) for (const key of [UNREADABLE_KEY, STORAGE_KEY]) drop(local, key);
  return () => {
    try {
      for (const put of back) put();
    } catch {
      // Storage filled up meanwhile: the people and meetings still come back.
    }
  };
}

/**
 * Apply an edit started from `base` to the person as they are now: only what
 * was changed is written, so an answer or an absence added meanwhile (in
 * another tab) stays.
 */
export function applyEdit(base: Person, edited: Person, current: Person): Person {
  const out: Person = { ...edited };
  const changed = (key: keyof Person) => JSON.stringify(base[key]) !== JSON.stringify(edited[key]);
  const merge = <T extends { id: string }>(was: T[], next: T[], now: T[]): T[] => {
    const removed = new Set(was.map((x) => x.id).filter((id) => !next.some((x) => x.id === id)));
    const known = new Set([...was, ...now].map((x) => x.id));
    return [...now.filter((x) => !removed.has(x.id)), ...next.filter((x) => !known.has(x.id))];
  };
  for (const key of ["name", "email", "kind", "tags", "timeZone", "weekly", "busy"] as const) {
    if (!changed(key)) Object.assign(out, { [key]: current[key] });
  }
  if (!out.email) delete out.email;
  out.exceptions = merge(base.exceptions, edited.exceptions, current.exceptions);
  out.absences = merge(base.absences, edited.absences, current.absences);
  return out;
}

/**
 * People with an edit saved. `base` is the person as they were when the edit
 * started, null for someone new. Null when the person was deleted meanwhile (in
 * another tab): saving would bring them back.
 */
export function saveEdit(people: readonly Person[], base: Person | null, edited: Person): Person[] | null {
  if (!base) return [...people, edited];
  if (!people.some((p) => p.id === edited.id)) return null;
  return people.map((p) => (p.id === edited.id ? applyEdit(base, edited, p) : p));
}

/* ---------- JSON backup ---------- */

export function exportJson(state: AppState): string {
  return JSON.stringify({ app: "slotmatch", ...state }, null, 2);
}

export class ImportError extends Error {
  override name = "ImportError";
}

/**
 * Whether a backup holds entries that reading leaves out: they would be missing
 * after an import, and with `replace` nothing of them would stay.
 */
export function partlyUnreadable(text: string): boolean {
  try {
    const raw: unknown = JSON.parse(text);
    const read = migrate(raw);
    return read !== null && leftOut(raw, read);
  } catch {
    return false;
  }
}

/** `replace` swaps people and meetings; `merge` upserts them by id. Settings are kept. */
export function importJson(current: AppState, text: string, mode: "merge" | "replace"): AppState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ImportError("The file is not valid JSON.");
  }
  const incoming = migrate(raw, current.settings.timeZone);
  if (!incoming) throw new ImportError("The file is not a slotmatch backup.");
  if (mode === "replace") return { ...current, people: incoming.people, meetings: incoming.meetings };
  const upsert = <T extends { id: string }>(base: T[], add: T[]) => {
    const byId = new Map(base.map((x) => [x.id, x]));
    for (const x of add) byId.set(x.id, x);
    return [...byId.values()];
  };
  return {
    ...current,
    people: upsert(current.people, incoming.people),
    meetings: upsert(current.meetings, incoming.meetings),
  };
}

/* ---------- demo ---------- */

const weekdays = (days: number[], startH: number, endH: number, level: WeeklyBlock["level"] = "available"): WeeklyBlock[] =>
  days.map((day) => ({ day: day as WeeklyBlock["day"], startMin: startH * 60, endMin: endH * 60, level }));

/** Absolute interval on the `n`-th working day after today (0 = the next one), local time in `tz`. */
function workday(now: Ms, tz: string, n: number, startH: number, endH: number) {
  const today = localParts(now, tz);
  let seen = -1;
  for (let offset = 1; offset < 30; offset++) {
    const p = localParts(zonedTime(today.year, today.month, today.day + offset, 12 * 60, tz), tz);
    if (p.weekday > 4 || ++seen < n) continue;
    return {
      start: zonedTime(p.year, p.month, p.day, startH * 60, tz),
      end: zonedTime(p.year, p.month, p.day, endH * 60, tz),
    };
  }
  throw new Error("unreachable: a working day exists within 30 days");
}

/** Six team members across zones and two candidates who answered for the next working days. */
export function demoState(now: Ms, timeZone = "Europe/Paris"): AppState {
  const MON_FRI = [0, 1, 2, 3, 4];
  const member = (id: string, name: string, tags: string[], tz: string, weekly: WeeklyBlock[], email?: string): Person => ({
    id,
    name,
    ...(email ? { email } : {}),
    kind: "member",
    tags,
    timeZone: tz,
    weekly,
    exceptions: [],
    busy: [],
    absences: [],
  });
  const people: Person[] = [
    member("demo-alice", "Alice Martin", ["engineering", "backend"], "Europe/Paris", [
      ...weekdays(MON_FRI, 9, 12),
      ...weekdays(MON_FRI, 14, 18, "preferred"),
    ], "alice@example.com"),
    member("demo-bruno", "Bruno Costa", ["engineering", "frontend"], "Europe/Lisbon", [
      ...weekdays([0, 1, 2, 3], 9, 13),
      ...weekdays([1, 3], 14, 17, "preferred"),
    ], "bruno@example.com"),
    member("demo-chen", "Chen Wei", ["engineering", "backend"], "Asia/Singapore", weekdays(MON_FRI, 10, 19)),
    member("demo-dana", "Dana Brooks", ["hr"], "America/New_York", [
      ...weekdays(MON_FRI, 8, 10, "preferred"),
      ...weekdays(MON_FRI, 10, 16),
    ], "dana@example.com"),
    member("demo-elif", "Elif Kaya", ["hr", "recruiting"], "Europe/Istanbul", weekdays(MON_FRI, 9, 17)),
    member("demo-farid", "Farid Haddad", ["design"], "Europe/Paris", weekdays([0, 2, 4], 9, 17)),
  ];
  const alice = people[0]!;
  const sprint = workday(now, alice.timeZone, 1, 10, 11);
  alice.exceptions.push({ id: "demo-alice-sprint", ...sprint, kind: "busy", note: "Sprint review" });
  // Bruno is off all next week; Dana takes the afternoon of the third working day off.
  const bruno = people[1]!;
  const t = localParts(now, bruno.timeZone);
  const monday = t.day - t.weekday + 7;
  bruno.absences.push({ id: "demo-bruno-vacation", kind: "vacation", from: toDate(t.year, t.month, monday), to: toDate(t.year, t.month, monday + 4) });
  const dana = people[3]!;
  const d = localParts(workday(now, dana.timeZone, 2, 12, 13).start, dana.timeZone);
  const date = toDate(d.year, d.month, d.day);
  dana.absences.push({ id: "demo-dana-dentist", kind: "other", from: date, to: date, fromPm: true, note: "Dentist" });

  const candidate = (id: string, name: string, tz: string, slots: [number, number, number, ("available" | "preferred")?][], email?: string): Person => ({
    id,
    name,
    ...(email ? { email } : {}),
    kind: "external",
    tags: ["candidate"],
    timeZone: tz,
    weekly: [],
    exceptions: slots.map(([day, a, b, kind], i) => ({ id: `${id}-${i}`, ...workday(now, tz, day, a, b), kind: kind ?? "available" })),
    busy: [],
    absences: [],
  });
  people.push(
    candidate("demo-gabriel", "Gabriel Silva", "America/Sao_Paulo", [
      [0, 9, 12],
      [1, 8, 10],
      [1, 10, 12, "preferred"],
      [2, 9, 13],
    ], "gabriel@example.net"),
    candidate("demo-hana", "Hana Sato", "Asia/Tokyo", [
      [0, 16, 21],
      [2, 17, 22, "preferred"],
      [3, 16, 20],
    ]),
  );
  return { version: STATE_VERSION, people, meetings: [], settings: defaultSettings(timeZone) };
}
