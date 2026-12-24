import { useEffect, useState, type FormEvent } from "react";
import { isValidTimeZone, zonedTime } from "../../core/expand";
import { isWholeCalendar, parseIcs } from "../../core/ics";
import { DAY, type AvailabilityException, type BusyEvent, type Person, type WeeklyBlock } from "../../core/model";
import { newId, saveEdit } from "../../core/store";
import { AbsenceForm, AbsenceLine } from "../AbsenceForm";
import { href, navigate } from "../router";
import { browserTimeZone, fmtSlot, isoDate, parseMinutes, readSession, TimeZoneSelect, useStore, writeSession } from "../state";
import { WeekGrid, type Cell } from "../WeekGrid";

const STEP = 30;
const ROWS = (24 * 60) / STEP;
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const COLUMNS = WEEKDAYS.map((d) => ({ key: d, label: d }));

function blocksToCells(weekly: readonly WeeklyBlock[]): Cell[] {
  const cells: Cell[] = new Array(7 * ROWS).fill(0);
  for (const b of weekly) {
    for (let r = 0; r < ROWS; r++) {
      const s = r * STEP;
      if (s < b.endMin && s + STEP > b.startMin) {
        const i = b.day * ROWS + r;
        cells[i] = Math.max(cells[i]!, b.level === "preferred" ? 2 : 1) as Cell;
      }
    }
  }
  return cells;
}

function cellsToBlocks(cells: readonly Cell[]): WeeklyBlock[] {
  const out: WeeklyBlock[] = [];
  for (let day = 0; day < 7; day++) {
    let r = 0;
    while (r < ROWS) {
      const v = cells[day * ROWS + r]!;
      if (!v) {
        r++;
        continue;
      }
      const start = r;
      while (r < ROWS && cells[day * ROWS + r] === v) r++;
      out.push({ day: day as WeeklyBlock["day"], startMin: start * STEP, endMin: r * STEP, level: v === 2 ? "preferred" : "available" });
    }
  }
  return out;
}

function blankPerson(timeZone: string): Person {
  return { id: newId(), name: "", kind: "member", tags: [], timeZone, weekly: [], exceptions: [], busy: [], absences: [] };
}

/** An edit not saved yet, kept for this tab: another page or a reload doesn't lose it. */
interface Unsaved {
  /** The person as they were when the edit started. */
  base: Person;
  draft: Person;
  tagsText: string;
}

function startEdit(person: Person): Unsaved {
  return { base: person, draft: structuredClone(person), tagsText: person.tags.join(", ") };
}

export function PersonEditPage({ id }: { id: string }) {
  const { state, update } = useStore();
  const isNew = id === "new";
  const existing = state.people.find((p) => p.id === id);
  const sessionKey = `draft:${id}`;
  // Someone deleted since (in another tab) does not come back through an edit left unfinished here.
  const [kept] = useState(() => (isNew || existing ? readSession<Unsaved>(sessionKey) : null));
  const fresh = () => (isNew ? startEdit(blankPerson(browserTimeZone())) : existing && startEdit(existing));
  const [edit, setEdit] = useState<Unsaved | undefined>(() => kept ?? fresh());
  const [cells, setCells] = useState<Cell[]>(() => blocksToCells(edit?.draft.weekly ?? []));
  const [showKept, setShowKept] = useState(kept !== null);
  const [icsNote, setIcsNote] = useState<{ text: string; warnings: string[]; before?: BusyEvent[] } | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const dirty = edit && (JSON.stringify(edit.draft) !== JSON.stringify(edit.base) || edit.tagsText !== edit.base.tags.join(", "));
    writeSession(sessionKey, dirty ? edit : null);
  }, [sessionKey, edit]);

  if (!edit) {
    return (
      <section className="page">
        <h1>Person not found</h1>
        <p>
          <a href={href("/people")}>Back to people</a>
        </p>
      </section>
    );
  }

  const { base, draft, tagsText } = edit;
  const set = (patch: Partial<Person>) => setEdit((e) => e && { ...e, draft: { ...e.draft, ...patch } });
  const setTagsText = (text: string) => setEdit((e) => e && { ...e, tagsText: text });
  const leave = () => {
    writeSession(sessionKey, null);
    navigate("/people");
  };
  const discard = () => {
    const start = fresh();
    setEdit(start);
    setCells(blocksToCells(start?.draft.weekly ?? []));
    setShowKept(false);
  };
  const now = Date.now();

  const onSave = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim()) {
      setError("Give this person a name.");
      return;
    }
    const person: Person = {
      ...draft,
      name: draft.name.trim(),
      email: draft.email?.trim() || undefined,
      tags: [...new Set(tagsText.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean))],
    };
    if (!person.email) delete person.email;
    let gone = false;
    update((s) => {
      const people = saveEdit(s.people, isNew ? null : base, person);
      gone = !people;
      return people ? { ...s, people } : s;
    }, `Saved ${person.name}.`);
    if (gone) setError("Nothing was saved: this person was deleted in another tab.");
    else leave();
  };

  const onDelete = () => {
    if (!confirm(`Delete ${draft.name || "this person"}? Their booked meetings stay, without them.`)) return;
    update(
      (s) => ({
        ...s,
        people: s.people.filter((p) => p.id !== draft.id),
        meetings: s.meetings.map((m) => ({ ...m, attendeeIds: m.attendeeIds.filter((a) => a !== draft.id) })),
      }),
      `Deleted ${existing?.name ?? "this person"}.`,
    );
    leave();
  };

  const onIcs = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text().catch(() => "");
    if (!/^BEGIN:VCALENDAR/im.test(text)) {
      setIcsNote({ text: `${file.name} is not a calendar file (.ics). Nothing was imported.`, warnings: [] });
      return;
    }
    if (!isWholeCalendar(text)) {
      setIcsNote({ text: `${file.name} is damaged or was cut short. Nothing was imported: download it again.`, warnings: [] });
      return;
    }
    const range = { start: now - 7 * DAY, end: now + 120 * DAY };
    const { events, warnings } = parseIcs(text, { range, defaultTimeZone: draft.timeZone });
    set({ busy: events });
    setIcsNote({ text: `Imported ${events.length} busy ${events.length === 1 ? "event" : "events"} for the next 4 months.`, warnings, before: draft.busy });
  };

  const upcomingBusy = draft.busy.filter((b) => b.end > now).slice(0, 6);
  const exceptions = [...draft.exceptions].sort((a, b) => a.start - b.start);
  const absences = [...draft.absences].sort((a, b) => a.from.localeCompare(b.from));

  return (
    <section className="page">
      <p className="crumbs">
        <a href={href("/people")}>People</a> / {isNew ? "New person" : existing?.name}
      </p>
      <form onSubmit={onSave} className="stack">
        <div className="page-head">
          <h1>{isNew ? "New person" : "Edit person"}</h1>
          <div className="actions">
            {!isNew && (
              <button type="button" className="danger" onClick={onDelete}>
                Delete
              </button>
            )}
            <button type="button" onClick={leave}>
              Cancel
            </button>
            <button type="submit" className="primary">
              Save
            </button>
          </div>
        </div>
        {error && (
          <p className="banner warn" role="alert">
            {error}
          </p>
        )}
        {showKept && (
          <p className="banner" role="status">
            These are the changes you had not saved.{" "}
            <button type="button" className="link" onClick={discard}>
              Discard them
            </button>
          </p>
        )}

        <fieldset className="card form-grid">
          <legend>Identity</legend>
          <label>
            Name
            <input value={draft.name} onChange={(e) => set({ name: e.target.value })} required autoFocus={isNew} />
          </label>
          <label>
            Email <span className="muted">(optional, used in .ics invites)</span>
            <input type="email" value={draft.email ?? ""} onChange={(e) => set({ email: e.target.value })} />
          </label>
          <label>
            Tags <span className="muted">(comma separated)</span>
            <input value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="engineering, hr, candidate" />
          </label>
          <label>
            Time zone
            <TimeZoneSelect value={draft.timeZone} onChange={(tz) => isValidTimeZone(tz) && set({ timeZone: tz })} />
          </label>
          <div className="radio-row" role="radiogroup" aria-label="Kind">
            <span>Kind</span>
            <label>
              <input type="radio" checked={draft.kind === "member"} onChange={() => set({ kind: "member" })} /> Member
            </label>
            <label>
              <input type="radio" checked={draft.kind === "external"} onChange={() => set({ kind: "external" })} /> External (candidate, client…)
            </label>
          </div>
        </fieldset>

        <fieldset className="card">
          <legend>Weekly hours</legend>
          <p className="muted">Recurring every week, in {draft.timeZone.replace(/_/g, " ")} time.</p>
          <WeekGrid
            label={`Weekly availability of ${draft.name || "this person"}`}
            columns={COLUMNS}
            stepMin={STEP}
            rows={ROWS}
            value={cells}
            onChange={(next) => {
              setCells(next);
              set({ weekly: cellsToBlocks(next) });
            }}
            scrollToMin={state.settings.dayStartMin}
          />
        </fieldset>

        <fieldset className="card">
          <legend>Absences</legend>
          <p className="muted">Vacation, sick leave and other days away, in {draft.timeZone.replace(/_/g, " ")} dates. Nothing is matched on these days.</p>
          {absences.length > 0 ? (
            <ul className="plain-list">
              {absences.map((a) => (
                <li key={a.id}>
                  <AbsenceLine absence={a} />
                  <button type="button" className="link" onClick={() => set({ absences: draft.absences.filter((x) => x.id !== a.id) })}>
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">None.</p>
          )}
          <AbsenceForm timeZone={draft.timeZone} onAdd={(a) => set({ absences: [...draft.absences, a] })} />
        </fieldset>

        <fieldset className="card">
          <legend>Exceptions</legend>
          <p className="muted">One-off changes: an extra evening, a busy afternoon, a candidate's answer.</p>
          {exceptions.length > 0 ? (
            <ul className="plain-list">
              {exceptions.map((x) => (
                <li key={x.id}>
                  <span className={`badge ex-${x.kind}`}>{x.kind}</span> {fmtSlot(x.start, x.end, draft.timeZone)}
                  {x.end - x.start > DAY ? ` → ${isoDate(x.end, draft.timeZone)}` : ""}
                  {x.note ? <span className="muted"> · {x.note}</span> : null}
                  <button type="button" className="link" onClick={() => set({ exceptions: draft.exceptions.filter((e) => e.id !== x.id) })}>
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">None.</p>
          )}
          <ExceptionForm timeZone={draft.timeZone} onAdd={(x) => set({ exceptions: [...draft.exceptions, x] })} />
        </fieldset>

        <fieldset className="card">
          <legend>Calendar (.ics)</legend>
          <p className="muted">
            Import an export from Google Calendar, Outlook or Apple Calendar. Events marked busy block matching; daily and weekly repeats
            are expanded.
          </p>
          <div className="actions">
            <label className="file-button">
              Import .ics file
              <input type="file" accept=".ics,text/calendar" onChange={(e) => (void onIcs(e.target.files?.[0]), (e.target.value = ""))} />
            </label>
            {draft.busy.length > 0 && (
              <button type="button" onClick={() => (set({ busy: [] }), setIcsNote(null))}>
                Clear {draft.busy.length} imported events
              </button>
            )}
          </div>
          {icsNote && (
            <div className="banner" role="status">
              {icsNote.text}{" "}
              {icsNote.before && (
                <button type="button" className="link" onClick={() => (set({ busy: icsNote.before }), setIcsNote(null))}>
                  Undo
                </button>
              )}
              {icsNote.warnings.map((w) => (
                <div key={w} className="muted">
                  {w}
                </div>
              ))}
            </div>
          )}
          {upcomingBusy.length > 0 && (
            <ul className="plain-list">
              {upcomingBusy.map((b, i) => (
                <li key={i}>
                  {fmtSlot(b.start, b.end, draft.timeZone)} {b.title ? <span className="muted">· {b.title}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </fieldset>
      </form>
    </section>
  );
}

function ExceptionForm({ timeZone, onAdd }: { timeZone: string; onAdd: (x: AvailabilityException) => void }) {
  const [date, setDate] = useState(() => isoDate(Date.now(), timeZone));
  const [from, setFrom] = useState("09:00");
  const [to, setTo] = useState("17:00");
  const [kind, setKind] = useState<AvailabilityException["kind"]>("busy");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  const add = () => {
    const [y, m, d] = date.split("-").map(Number);
    const a = parseMinutes(from);
    let b = parseMinutes(to);
    if (b === 0) b = 1440;
    if (!y || !m || !d || Number.isNaN(a) || Number.isNaN(b) || b <= a) {
      setError("Pick a date and an end time after the start time.");
      return;
    }
    setError("");
    onAdd({
      id: newId(),
      start: zonedTime(y, m - 1, d, a, timeZone),
      end: zonedTime(y, m - 1, d, b, timeZone),
      kind,
      ...(note.trim() ? { note: note.trim() } : {}),
    });
    setNote("");
  };

  return (
    <div className="inline-form">
      <label>
        Date
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
      </label>
      <label>
        From
        <input type="time" step={900} value={from} onChange={(e) => setFrom(e.target.value)} />
      </label>
      <label>
        To
        <input type="time" step={900} value={to} onChange={(e) => setTo(e.target.value)} />
      </label>
      <label>
        Type
        <select value={kind} onChange={(e) => setKind(e.target.value as AvailabilityException["kind"])}>
          <option value="busy">Busy</option>
          <option value="available">Available</option>
          <option value="preferred">Preferred</option>
        </select>
      </label>
      <label className="grow">
        Note
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" />
      </label>
      <button type="button" onClick={add}>
        Add
      </button>
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
