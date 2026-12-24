import { describe, expect, test } from "bun:test";
import { findSlots } from "./match";
import type { Person } from "./model";
import {
  applyEdit,
  demoState,
  dropKept,
  emptyState,
  exportJson,
  ImportError,
  importJson,
  load,
  migrate,
  partlyUnreadable,
  preserveUnreadable,
  save,
  saveEdit,
  STORAGE_KEY,
  UNREADABLE_KEY,
  type AppState,
} from "./store";

class MemoryStorage {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, v);
  }
}

const NOW = Date.parse("2026-10-12T10:00:00Z");

describe("load / save", () => {
  test("round-trip through storage", () => {
    const storage = new MemoryStorage();
    const state = demoState(NOW);
    expect(save(state, storage)).toBe(true);
    expect(storage.data.has(STORAGE_KEY)).toBe(true);
    expect(load(storage)).toEqual(state);
  });

  test("missing, corrupt or foreign data gives an empty state", () => {
    expect(load(new MemoryStorage(), "Europe/Paris")).toEqual(emptyState("Europe/Paris"));
    for (const bad of ["{not json", "null", "[]", '{"version":99,"people":[]}', '{"people":"nope"}']) {
      const s = new MemoryStorage();
      s.setItem(STORAGE_KEY, bad);
      expect(load(s)).toEqual(emptyState());
    }
  });

  test("a throwing storage does not crash", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(load(broken)).toEqual(emptyState());
    expect(save(emptyState(), broken)).toBe(false);
  });
});

describe("preserveUnreadable", () => {
  test("copies unreadable data aside before it can be overwritten", () => {
    for (const bad of ['{"version":2,"people":[{"id":"x","name":"From the future"}]}', "{broken json"]) {
      const s = new MemoryStorage();
      s.setItem(STORAGE_KEY, bad);
      expect(preserveUnreadable(s)).toBe(true);
      save(load(s), s);
      expect(s.getItem(UNREADABLE_KEY)).toBe(bad);
    }
  });
  test("copies the data aside when only a part of it cannot be read", () => {
    const damage: ((s: AppState) => unknown)[] = [
      (s) => ({ ...s, people: s.people.map((p, i) => (i ? p : { ...p, name: 5 })) }),
      (s) => ({ ...s, meetings: [{ id: "m", title: "No time" }] }),
      (s) => ({ ...s, people: s.people.map((p) => ({ ...p, exceptions: [...p.exceptions, { start: "soon" }] })) }),
    ];
    for (const make of damage) {
      const s = new MemoryStorage();
      const text = JSON.stringify(make(demoState(NOW)));
      s.setItem(STORAGE_KEY, text);
      expect(preserveUnreadable(s)).toBe(true);
      expect(s.getItem(UNREADABLE_KEY)).toBe(text);
    }
  });
  test("without room for the copy, the damaged data is not saved over until there is", () => {
    class SmallStorage extends MemoryStorage {
      room = 0;
      override setItem(k: string, v: string) {
        const used = [...this.data].reduce((n, [key, text]) => n + (key === k ? 0 : text.length), 0);
        if (used + v.length > this.room) throw new Error("quota");
        super.setItem(k, v);
      }
    }
    const state = demoState(NOW);
    const text = JSON.stringify({ ...state, people: [...state.people, { id: "x", name: 5 }] });
    const s = new SmallStorage();
    s.room = text.length + 100;
    s.setItem(STORAGE_KEY, text);
    expect(save(load(s), s)).toBe(false);
    expect(s.getItem(STORAGE_KEY)).toBe(text);
    s.room *= 2;
    expect(save(load(s), s)).toBe(true);
    expect(s.getItem(UNREADABLE_KEY)).toBe(text);
  });
  test("leaves readable or missing data alone", () => {
    const s = new MemoryStorage();
    expect(preserveUnreadable(s)).toBe(false);
    save(demoState(NOW), s);
    expect(preserveUnreadable(s)).toBe(false);
    expect(s.getItem(UNREADABLE_KEY)).toBeNull();
  });
});

describe("dropKept", () => {
  class FullStorage extends MemoryStorage {
    get length() {
      return this.data.size;
    }
    key(i: number) {
      return [...this.data.keys()][i] ?? null;
    }
    removeItem(k: string) {
      this.data.delete(k);
    }
  }
  test("deleting everything drops the unfinished edits and the unreadable copy, and can be undone", () => {
    const session = new FullStorage();
    session.setItem("slotmatch:draft:demo-alice", "{}");
    session.setItem("slotmatch:draft:new", "{}");
    session.setItem("slotmatch:match", "{}");
    session.setItem("other-site:draft", "{}");
    const local = new FullStorage();
    local.setItem(STORAGE_KEY, "{broken json");
    local.setItem(UNREADABLE_KEY, "{broken earlier");
    local.setItem("other-site", "{}");
    const [was, had] = [new Map(session.data), new Map(local.data)];

    const putBack = dropKept(session, local);
    expect([...session.data.keys(), ...local.data.keys()]).toEqual(["other-site:draft", "other-site"]);
    expect(save(emptyState(), local)).toBe(true);
    expect(local.getItem(UNREADABLE_KEY)).toBeNull();

    putBack();
    expect([...session.data].sort()).toEqual([...was].sort());
    expect([...local.data].sort()).toEqual([...had].sort());
  });
  test("blocked storage is no obstacle", () => {
    expect(() => dropKept(null, null)()).not.toThrow();
  });
});

describe("migrate", () => {
  test("upgrades a v0 shape and sanitizes entries", () => {
    const v0 = {
      people: [
        { id: "a", name: "A", tags: ["x", "x", 3], timeZone: "Not/AZone", weekly: [{ day: 0, startMin: 540, endMin: 600 }, { day: 9, startMin: 0, endMin: 1 }] },
        { id: "a", name: "duplicate" },
        { name: "no id" },
      ],
      meetings: [{ id: "m", start: 1, end: 2, attendeeIds: ["a", 5] }, { id: "bad", start: 5, end: 1 }],
    };
    const s = migrate(v0, "Europe/Paris")!;
    expect(s.version).toBe(1);
    expect(s.settings.timeZone).toBe("Europe/Paris");
    expect(s.people).toEqual([
      { id: "a", name: "A", kind: "member", tags: ["x"], timeZone: "UTC", weekly: [{ day: 0, startMin: 540, endMin: 600, level: "available" }], exceptions: [], busy: [], absences: [] },
    ]);
    expect(s.meetings).toEqual([{ id: "m", title: "", start: 1, end: 2, attendeeIds: ["a"], createdAt: 0 }]);
  });
  test("keeps valid absences and drops broken ones", () => {
    const s = migrate({
      version: 1,
      people: [
        {
          id: "a",
          name: "A",
          absences: [
            { id: "ok", kind: "sick", from: "2026-10-12", to: "2026-10-13", toAm: true, fromPm: "yes" },
            { kind: "nope", from: "2026-10-20", to: "2026-10-20" },
            { id: "reversed", from: "2026-10-13", to: "2026-10-12" },
            { id: "impossible", from: "2026-02-30", to: "2026-03-01" },
            { id: "both-halves", from: "2026-10-12", to: "2026-10-12", fromPm: true, toAm: true },
          ],
        },
      ],
    })!;
    const [ok, other, ...rest] = s.people[0]!.absences;
    expect(ok).toEqual({ id: "ok", kind: "sick", from: "2026-10-12", to: "2026-10-13", toAm: true });
    expect(other).toMatchObject({ kind: "other", from: "2026-10-20" });
    expect(rest).toEqual([]);
  });
  test("drops times outside the calendar, which no page could draw", () => {
    const s = migrate({
      version: 1,
      people: [{ id: "a", name: "A", exceptions: [{ start: 1, end: 1e300, kind: "busy" }], busy: [{ start: -1e17, end: 2 }] }],
      meetings: [{ id: "m", start: 1, end: 9e15 }],
    })!;
    expect(s.people[0]).toMatchObject({ exceptions: [], busy: [] });
    expect(s.meetings).toEqual([]);
  });
  test("rejects non-slotmatch data", () => {
    expect(migrate(42)).toBeNull();
    expect(migrate({ version: 2, people: [] })).toBeNull();
  });
});

describe("applyEdit", () => {
  const base = demoState(NOW).people[1]!;
  const [holiday] = base.absences;

  test("writes what was changed and keeps what was added meanwhile", () => {
    const edited = { ...base, name: "Bruno C.", exceptions: [{ id: "mine", start: 1, end: 2, kind: "busy" as const }] };
    const now = {
      ...base,
      timeZone: "Europe/Madrid",
      exceptions: [{ id: "answer", start: 3, end: 4, kind: "available" as const }],
      absences: [...base.absences, { ...holiday!, id: "added" }],
    };
    const out = applyEdit(base, edited, now);
    expect(out).toMatchObject({ name: "Bruno C.", timeZone: "Europe/Madrid" });
    expect(out.exceptions.map((x) => x.id)).toEqual(["answer", "mine"]);
    expect(out.absences.map((a) => a.id)).toEqual([holiday!.id, "added"]);
  });
  test("what was removed stays removed", () => {
    const { email: _, ...rest } = base;
    const out = applyEdit(base, { ...rest, absences: [] }, base);
    expect(out.absences).toEqual([]);
    expect("email" in out).toBe(false);
  });
});

describe("saveEdit", () => {
  const [alice, bruno] = demoState(NOW).people as [Person, Person];

  test("an edit of someone deleted meanwhile does not bring them back", () => {
    expect(saveEdit([alice], bruno, { ...bruno, name: "Bruno C." })).toBeNull();
  });
  test("a new person is added, an edited one stays in place", () => {
    expect(saveEdit([alice], null, bruno)).toEqual([alice, bruno]);
    expect(saveEdit([alice, bruno], alice, { ...alice, name: "Alice M." })!.map((p) => p.name)).toEqual(["Alice M.", "Bruno Costa"]);
  });
});

describe("JSON backup", () => {
  const base: AppState = { ...emptyState("Asia/Tokyo"), people: demoState(NOW).people.slice(0, 2) };

  test("replace", () => {
    const backup = exportJson(demoState(NOW));
    const out = importJson(base, backup, "replace");
    expect(out.people).toHaveLength(8);
    expect(out.settings.timeZone).toBe("Asia/Tokyo");
  });

  test("merge upserts by id", () => {
    const changed = { ...base.people[0]!, name: "Alice M." };
    const extra = { ...base.people[1]!, id: "new" };
    const out = importJson(base, JSON.stringify({ version: 1, people: [changed, extra], meetings: [] }), "merge");
    expect(out.people.map((p) => p.name)).toEqual(["Alice M.", "Bruno Costa", "Bruno Costa"]);
    expect(out.people.map((p) => p.id)).toEqual(["demo-alice", "demo-bruno", "new"]);
  });

  test("a backup damaged in part is told from a whole one", () => {
    const whole = JSON.parse(exportJson(demoState(NOW)));
    expect(partlyUnreadable(JSON.stringify(whole))).toBe(false);
    const [first, ...others] = whole.people;
    expect(partlyUnreadable(JSON.stringify({ ...whole, people: [{ ...first, name: 7 }, ...others] }))).toBe(true);
    expect(partlyUnreadable(JSON.stringify({ ...whole, people: [{ ...first, absences: [{ from: "x" }] }, ...others] }))).toBe(true);
    // Not a backup at all: importJson refuses it.
    expect(partlyUnreadable('{"hello":1}')).toBe(false);
  });

  test("invalid files throw ImportError", () => {
    expect(() => importJson(base, "nope", "merge")).toThrow(ImportError);
    expect(() => importJson(base, '{"hello":1}', "merge")).toThrow(ImportError);
  });
});

describe("demo", () => {
  test("six members and two candidates", () => {
    const s = demoState(NOW);
    expect(s.people.filter((p) => p.kind === "member")).toHaveLength(6);
    expect(s.people.filter((p) => p.kind === "external" && p.tags.includes("candidate"))).toHaveLength(2);
  });
  test("each candidate can meet one engineer and one HR person within the coming week", () => {
    const s = demoState(NOW);
    const range = { start: NOW, end: NOW + 7 * 86_400_000 };
    for (const id of ["demo-gabriel", "demo-hana"]) {
      const r = findSlots(
        {
          range,
          durationMin: 45,
          requirements: [
            { kind: "person", id },
            { kind: "tag", tag: "engineering", count: 1 },
            { kind: "tag", tag: "hr", count: 1 },
          ],
        },
        s.people,
      );
      expect(r.slots.length).toBeGreaterThan(0);
    }
  });
});
