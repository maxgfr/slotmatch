import { describe, expect, test } from "bun:test";
import { isBooked, noLongerFree } from "./match";
import type { Interval, Meeting, Person, WeeklyBlock } from "./model";
import { overDailyCap, planBatch, type BatchInput } from "./planner";

const utc = (iso: string) => Date.parse(iso);
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const MONDAY = { start: utc("2026-10-12T00:00:00Z"), end: utc("2026-10-13T00:00:00Z") };

const block = (day: number, a: number, b: number): WeeklyBlock => ({ day: day as 0, startMin: a * 60, endMin: b * 60, level: "available" });
const person = (id: string, weekly: WeeklyBlock[], tags: string[] = [], kind: Person["kind"] = "member"): Person => ({
  id,
  name: id,
  kind,
  tags,
  timeZone: "UTC",
  weekly,
  exceptions: [],
  busy: [],
  absences: [],
});
const candidate = (id: string, weekly: WeeklyBlock[]) => person(id, weekly, ["candidate"], "external");

function input(over: Partial<BatchInput>): BatchInput {
  return {
    candidates: [],
    requirements: [{ kind: "tag", tag: "eng", count: 1 }],
    durationMin: 60,
    stepMin: 60,
    range: MONDAY,
    ...over,
  };
}

const overlapsAny = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;

describe("planBatch", () => {
  test("never double-books a panel member", () => {
    const people = [
      person("ann", [block(0, 9, 12)], ["eng"]),
      candidate("c1", [block(0, 9, 12)]),
      candidate("c2", [block(0, 9, 12)]),
      candidate("c3", [block(0, 9, 12)]),
    ];
    const r = planBatch(input({ candidates: ["c1", "c2", "c3"] }), people);
    expect(r.unplaced).toEqual([]);
    expect(r.placements).toHaveLength(3);
    expect(r.placements.map((p) => hhmm(p.slot.start))).toEqual(["09:00", "10:00", "11:00"]);
    for (const [i, a] of r.placements.entries()) {
      expect(a.panel).toEqual(["ann"]);
      for (const b of r.placements.slice(i + 1)) expect(overlapsAny(a.slot, b.slot)).toBe(false);
    }
  });

  test("an external person with the panel's tag is not an interviewer", () => {
    const people = [person("ann", [], ["eng"]), person("guest", [block(0, 9, 12)], ["eng"], "external"), candidate("c1", [block(0, 9, 12)])];
    const r = planBatch(input({ candidates: ["c1"] }), people);
    expect(r.placements).toEqual([]);
    expect(r.unplaced.map((u) => u.candidateId)).toEqual(["c1"]);
  });

  test("respects existing meetings and the buffer", () => {
    const people = [person("ann", [block(0, 9, 12)], ["eng"]), candidate("c1", [block(0, 9, 12)])];
    const meetings = [{ id: "m", title: "", start: utc("2026-10-12T09:00:00Z"), end: utc("2026-10-12T10:00:00Z"), attendeeIds: ["ann"], createdAt: 0 }];
    const r = planBatch(input({ candidates: ["c1"], bufferMin: 15, stepMin: 15 }), people, meetings);
    expect(hhmm(r.placements[0]!.slot.start)).toBe("10:15");
  });

  test("daily cap per interviewer", () => {
    const people = [
      person("ann", [block(0, 9, 17)], ["eng"]),
      candidate("c1", [block(0, 9, 17)]),
      candidate("c2", [block(0, 9, 17)]),
      candidate("c3", [block(0, 9, 17)]),
    ];
    const r = planBatch(input({ candidates: ["c1", "c2", "c3"], maxPerInterviewerPerDay: 2 }), people);
    expect(r.placements).toHaveLength(2);
    expect(r.unplaced).toHaveLength(1);
    expect(r.unplaced[0]!.reason).toContain("daily cap");
    expect(r.stats.complete).toBe(false);
  });

  test("the cap counts per day, so a second day helps", () => {
    const people = [
      person("ann", [block(0, 9, 17), block(1, 9, 17)], ["eng"]),
      candidate("c1", [block(0, 9, 17), block(1, 9, 17)]),
      candidate("c2", [block(0, 9, 17), block(1, 9, 17)]),
    ];
    const r = planBatch(
      input({ candidates: ["c1", "c2"], maxPerInterviewerPerDay: 1, range: { start: MONDAY.start, end: MONDAY.end + 86_400_000 } }),
      people,
    );
    expect(r.unplaced).toEqual([]);
    const days = r.placements.map((p) => new Date(p.slot.start).getUTCDate());
    expect(new Set(days).size).toBe(2);
  });

  test("backtracking succeeds where the greedy pass fails", () => {
    // c1 can only meet at 9 (with ann or bob); c2 only at 10, where only ann is free.
    // Each interviewer may do one interview a day. Greedy gives c1 to ann and strands c2.
    const people = [
      person("ann", [block(0, 9, 11)], ["eng"]),
      person("bob", [block(0, 9, 10)], ["eng"]),
      candidate("c1", [block(0, 9, 10)]),
      candidate("c2", [block(0, 10, 11)]),
    ];
    const base = input({ candidates: ["c1", "c2"], maxPerInterviewerPerDay: 1 });

    const greedy = planBatch({ ...base, budget: 0 }, people);
    expect(greedy.placements.map((p) => p.candidateId)).toEqual(["c1"]);
    expect(greedy.unplaced.map((u) => u.candidateId)).toEqual(["c2"]);

    const r = planBatch(base, people);
    expect(r.stats.complete).toBe(true);
    expect(r.stats.backtracks).toBeGreaterThan(0);
    const byCandidate = Object.fromEntries(r.placements.map((p) => [p.candidateId, p.panel]));
    expect(byCandidate).toEqual({ c1: ["bob"], c2: ["ann"] });
  });

  test("finds the plan that needs a slot outside the best ones", () => {
    // Ann has room for both only with c2 at 9:15 and c1 at 10:15, the last choice for c1.
    const at = (startMin: number, endMin: number): WeeklyBlock => ({ day: 0 as const, startMin, endMin, level: "available" });
    const people = [
      person("ann", [block(0, 9, 12)], ["eng"]),
      candidate("c1", [at(600, 675)]),
      candidate("c2", [at(555, 660)]),
    ];
    const r = planBatch(input({ candidates: ["c1", "c2"], stepMin: 15, maxPerInterviewerPerDay: 2 }), people);
    expect(r.unplaced).toEqual([]);
    const byCandidate = Object.fromEntries(r.placements.map((p) => [p.candidateId, hhmm(p.slot.start)]));
    expect(byCandidate).toEqual({ c1: "10:15", c2: "09:15" });
  });

  test("a search cut short does not claim that every slot was tried", () => {
    const all = [block(0, 9, 12)];
    const people = [person("ann", all, ["eng"]), ...["c1", "c2", "c3", "c4"].map((id) => candidate(id, all))];
    const batch = { candidates: ["c1", "c2", "c3", "c4"], stepMin: 15 };
    const cutShort = planBatch(input({ ...batch, budget: 3 }), people);
    expect(cutShort.unplaced).toHaveLength(1);
    expect(cutShort.unplaced[0]!.reason).toContain("not every combination was tried");
    const whole = planBatch(input({ ...batch, budget: 100_000 }), people);
    expect(whole.unplaced[0]!.reason).toStartWith("Every possible slot collides");
  });

  test("a candidate with no common time is reported with a reason", () => {
    const people = [person("ann", [block(0, 9, 10)], ["eng"]), candidate("c1", [block(0, 14, 15)]), candidate("c2", [block(0, 9, 10)])];
    const r = planBatch(input({ candidates: ["c1", "c2"] }), people);
    expect(r.placements.map((p) => p.candidateId)).toEqual(["c2"]);
    expect(r.unplaced).toEqual([{ candidateId: "c1", reason: "No time where the candidate and a full panel are free together." }]);
  });

  test("multi-requirement panels", () => {
    const people = [
      person("ann", [block(0, 9, 12)], ["eng"]),
      person("hal", [block(0, 9, 12)], ["hr"]),
      candidate("c1", [block(0, 9, 12)]),
      candidate("c2", [block(0, 9, 12)]),
    ];
    const r = planBatch(
      input({
        candidates: ["c1", "c2"],
        requirements: [
          { kind: "tag", tag: "eng", count: 1 },
          { kind: "tag", tag: "hr", count: 1 },
        ],
      }),
      people,
    );
    expect(r.placements).toHaveLength(2);
    for (const p of r.placements) expect(p.panel.sort()).toEqual(["ann", "hal"]);
    expect(overlapsAny(r.placements[0]!.slot, r.placements[1]!.slot)).toBe(false);
  });
});

test("a plan that placed nobody is not booked", () => {
  const { placements } = planBatch(input({ candidates: ["dan"] }), [candidate("dan", []), person("eve", [block(0, 9, 17)], ["eng"])]);
  expect(placements).toEqual([]);
  expect(isBooked([], [])).toBe(false);
  const meeting: Meeting = { id: "m", title: "", ...MONDAY, attendeeIds: ["eve"], createdAt: 0 };
  expect([isBooked([meeting], []), isBooked([meeting], [meeting])]).toEqual([false, true]);
});

test("a plan is not booked over the daily cap once another interview was booked that day", () => {
  const people = [candidate("cara", [block(0, 9, 11)]), person("eve", [block(0, 9, 17)], ["eng"])];
  const mine = planBatch(input({ candidates: ["cara"], maxPerInterviewerPerDay: 1 }), people).placements.map(
    (p): Meeting => ({ id: "mine", title: "", start: p.slot.start, end: p.slot.end, attendeeIds: p.slot.attendees, createdAt: 0 }),
  );
  const at = (day: string, id: string, who: string): Meeting => ({ id, title: "", start: utc(`${day}T15:00:00Z`), end: utc(`${day}T16:00:00Z`), attendeeIds: [who], createdAt: 0 });
  const over = (booked: Meeting[], cap = 1) => overDailyCap(mine, booked, ["cara"], cap, "UTC").map((m) => m.id);
  const afternoon = at("2026-10-12", "theirs", "eve");
  expect(noLongerFree(mine, people, [afternoon])).toEqual([]);
  expect(over([afternoon])).toEqual(["mine"]);
  expect(over([afternoon], 2)).toEqual([]);
  // Another day, the candidate's own meetings, or this very plan already booked do not count.
  expect(over([at("2026-10-13", "later", "eve"), at("2026-10-12", "call", "cara"), ...mine])).toEqual([]);
});

describe("noLongerFree", () => {
  const people = [candidate("cara", [block(0, 9, 11)]), person("eve", [block(0, 9, 17)], ["eng"])];
  const plan = (id: string): Meeting[] =>
    planBatch(input({ candidates: ["cara"] }), people).placements.map((p) => ({ id, title: "", ...p.slot, attendeeIds: p.slot.attendees, createdAt: 0 }));

  test("the same plan made in two tabs is booked once", () => {
    const [mine, theirs] = [plan("mine"), plan("theirs")];
    expect(noLongerFree(mine, people, [])).toEqual([]);
    expect(noLongerFree(mine, people, theirs)).toEqual(mine);
    // Already booked: booking it again is no conflict with itself.
    expect(noLongerFree(mine, people, mine)).toEqual([]);
  });
  test("someone gone, away or within the buffer of another meeting is not free", () => {
    const mine = plan("mine");
    const next: Meeting = { id: "next", title: "", start: mine[0]!.end, end: mine[0]!.end + 3_600_000, attendeeIds: ["eve"], createdAt: 0 };
    expect(noLongerFree(mine, people, [next])).toEqual([]);
    expect(noLongerFree(mine, people, [next], 15)).toEqual(mine);
    expect(noLongerFree(mine, people.slice(0, 1), [])).toEqual(mine);
    const away = people.map((p) => ({ ...p, absences: [{ id: "a", kind: "sick" as const, from: "2026-10-12", to: "2026-10-12" }] }));
    expect(noLongerFree(mine, away, [])).toEqual(mine);
  });
});
