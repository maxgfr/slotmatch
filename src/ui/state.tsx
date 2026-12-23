import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { dropKept, emptyState, load, preserveUnreadable, save, STORAGE_KEY, UNREADABLE_KEY, type AppState } from "../core/store";
import type { Ms } from "../core/model";

/* ---------- store ---------- */

interface Store {
  state: AppState;
  /** With `undoText` ("Meeting cancelled."), the change can be undone until the next one. */
  update: (fn: (s: AppState) => AppState, undoText?: string, onUndo?: () => void) => void;
  /** Deletes the people, the meetings and everything kept beside them. Settings stay. */
  deleteAll: () => void;
  undoText: string | null;
  undo: () => void;
  /** How many changes were undone: a form opened before one starts again from the data. */
  undone: number;
  /** False when the last save to localStorage failed. */
  saved: boolean;
  /** Set when stored data could not be read, in whole or in part. */
  preserved: "all" | "part" | null;
  /** The localStorage key that holds that data. */
  keptUnder: string;
}

const StoreContext = createContext<Store | null>(null);

export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function session(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function storedText(): string | null {
  try {
    return storage()?.getItem(STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

/** How long a change can be undone. */
const UNDO_MS = 30_000;

const memory = { getItem: () => null, setItem: () => {} };

export function StoreProvider({ children }: { children: ReactNode }) {
  // Copy unreadable data aside before the first save replaces it.
  const [copied] = useState(() => {
    const s = storage();
    return s === null ? false : preserveUnreadable(s);
  });
  // Without room for a copy, nothing is saved and the old data stays where it was.
  const [keptUnder, setKeptUnder] = useState(copied === null ? STORAGE_KEY : UNREADABLE_KEY);
  const [firstText] = useState(storedText);
  const [state, setState] = useState<AppState>(() => load(storage() ?? memory, browserTimeZone()));
  const [preserved, setPreserved] = useState(() => (copied === false ? null : state.people.length || state.meetings.length ? ("part" as const) : ("all" as const)));
  const [saved, setSaved] = useState(true);
  const [undoable, setUndoable] = useState<{ text: string; before: AppState; onUndo?: () => void } | null>(null);
  const [undone, setUndone] = useState(0);
  const current = useRef(state);
  /** The stored text this tab last read or wrote. */
  const seen = useRef(firstText);

  const commit = useCallback((next: AppState) => {
    current.current = next;
    setState(next);
    const s = storage();
    const ok = s !== null && save(next, s);
    if (ok) {
      seen.current = storedText();
      setKeptUnder(UNREADABLE_KEY);
    }
    setSaved(ok);
  }, []);

  useEffect(() => commit(current.current), [commit]);

  // Keep several open tabs in sync.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      seen.current = storedText();
      current.current = load(storage() ?? memory, browserTimeZone());
      setState(current.current);
      setUndoable(null);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const update = useCallback(
    (fn: (s: AppState) => AppState, undoText?: string, onUndo?: () => void) => {
      // A tab that slept may not know yet what another one saved: start from that, never from an older copy.
      const text = storedText();
      const before = text !== null && text !== seen.current ? load(storage() ?? memory, browserTimeZone()) : current.current;
      const after = fn(before);
      commit(after);
      setUndoable(undoText && after !== before ? { text: undoText, before, onUndo } : null);
    },
    [commit],
  );
  const undo = useCallback(() => {
    if (!undoable) return;
    undoable.onUndo?.();
    commit(undoable.before);
    setUndoable(null);
    setUndone((n) => n + 1);
  }, [undoable, commit]);
  const deleteAll = useCallback(() => {
    let putBack = () => {};
    update(
      (s) => {
        putBack = dropKept(session(), storage());
        return { ...emptyState(), settings: s.settings };
      },
      "All data deleted.",
      () => (putBack(), setPreserved(preserved)),
    );
    setPreserved(null);
  }, [update, preserved]);
  useEffect(() => {
    if (!undoable) return;
    const timer = setTimeout(() => setUndoable(null), UNDO_MS);
    return () => clearTimeout(timer);
  }, [undoable]);

  const undoText = undoable?.text ?? null;
  const value = useMemo(
    () => ({ state, update, deleteAll, undoText, undo, undone, saved, preserved, keptUnder }),
    [state, update, deleteAll, undoText, undo, undone, saved, preserved, keptUnder],
  );
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useStore outside StoreProvider");
  return store;
}

export function readSession<T>(key: string): T | null {
  try {
    return JSON.parse(window.sessionStorage.getItem(`slotmatch:${key}`) ?? "null") as T | null;
  } catch {
    return null; // Unreadable or blocked storage.
  }
}

/** Null forgets the value. */
export function writeSession(key: string, value: unknown): void {
  try {
    if (value === null) window.sessionStorage.removeItem(`slotmatch:${key}`);
    else window.sessionStorage.setItem(`slotmatch:${key}`, JSON.stringify(value));
  } catch {
    // Not persisted across reloads; the in-memory value still works.
  }
}

/** `useState` that survives navigation and reloads within the tab (sessionStorage). `adjust` corrects what was kept. */
export function useSessionState<T>(key: string, init: () => T, adjust: (kept: T) => T = (v) => v): [T, (v: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => {
    const kept = readSession<T>(key);
    return kept ? adjust({ ...init(), ...kept }) : init();
  });
  useEffect(() => writeSession(key, value), [key, value]);
  return [value, setValue];
}

/** A form kept since an earlier day would only search the past: it starts today. */
export const notBefore =
  (today: string) =>
  <T extends { from: string }>(form: T): T =>
    form.from < today ? { ...form, from: today } : form;

/* ---------- time zones & formatting ---------- */

export const TIME_ZONES: string[] = (() => {
  const zones = Intl.supportedValuesOf("timeZone");
  return zones.includes("UTC") ? zones : ["UTC", ...zones];
})();

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = tz + JSON.stringify(opts);
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, ...opts });
    formatters.set(key, f);
  }
  return f;
}

/** "14:30" */
export const fmtTime = (ms: Ms, tz: string) => formatter(tz, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
/** "Mon 19 Oct" */
export const fmtDay = (ms: Ms, tz: string) => formatter(tz, { weekday: "short", day: "numeric", month: "short" }).format(ms);
/** "Mon 19 Oct, 14:30–15:15" */
export const fmtSlot = (start: Ms, end: Ms, tz: string) => `${fmtDay(start, tz)}, ${fmtTime(start, tz)}–${fmtTime(end, tz)}`;
/** "09:30" from minutes since midnight. */
export const fmtMinutes = (min: number) => `${String(Math.floor(min / 60) % 24).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
/** "09:30" → 570 */
export const parseMinutes = (hhmm: string) => {
  const m = hhmm.match(/^(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
/** Short zone name, e.g. "GMT+2" or "CEST". */
export const tzAbbr = (ms: Ms, tz: string) =>
  formatter(tz, { timeZoneName: "short" }).formatToParts(ms).find((p) => p.type === "timeZoneName")?.value ?? tz;
/** "2026-10-19" in a zone, for <input type=date>. */
export const isoDate = (ms: Ms, tz: string) => formatter(tz, { year: "numeric", month: "2-digit", day: "2-digit" }).format(ms).split("/").reverse().join("-");

/** "Mon 19 Oct" for a calendar date "2026-10-19". */
export const fmtDate = (date: string) => fmtDay(Date.parse(`${date}T12:00:00Z`), "UTC");
/** "October 2026", `month` 0-based. */
export const fmtMonth = (year: number, month: number) => formatter("UTC", { month: "long", year: "numeric" }).format(Date.UTC(year, month, 1));

export const fmtDuration =(min: number) => (min < 60 ? `${min} min` : min % 60 ? `${Math.floor(min / 60)} h ${min % 60}` : `${min / 60} h`);

/** Hours to two decimals: "7.33". */
export const fmtHours = (hours: number) => String(Math.round(hours * 100) / 100);

/* ---------- browser helpers ---------- */

export function download(filename: string, text: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Unique, sorted tags across people. */
export function allTags(people: readonly { tags: string[] }[]): string[] {
  return [...new Set(people.flatMap((p) => p.tags))].sort((a, b) => a.localeCompare(b));
}

/** A whole number that can be cleared and typed again: it is brought between the bounds when the field is left. */
export function NumberInput({ value, min, max, onChange, label }: { value: number; min: number; max: number; onChange: (n: number) => void; label?: string }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <input
      type="number"
      min={min}
      max={max}
      aria-label={label}
      value={text ?? value}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value !== "" && Number.isInteger(n) && n >= min && n <= max) onChange(n);
      }}
      onBlur={() => {
        const n = Math.min(max, Math.max(min, Math.floor(Number(text)) || min));
        if (text && n !== value) onChange(n);
        setText(null);
      }}
    />
  );
}

export function TimeZoneSelect({ value, onChange, id }: { value: string; onChange: (tz: string) => void; id?: string }) {
  return (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
      {!TIME_ZONES.includes(value) && <option value={value}>{value}</option>}
      {TIME_ZONES.map((tz) => (
        <option key={tz} value={tz}>
          {tz.replace(/_/g, " ")}
        </option>
      ))}
    </select>
  );
}
