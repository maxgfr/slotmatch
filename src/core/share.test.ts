import { describe, expect, test } from "bun:test";
import type { Meeting, Person } from "./model";
import {
  applyCalendar,
  applyResponse,
  buildCalendar,
  decodeCalendar,
  decodeRequest,
  decodeResponse,
  encodeCalendar,
  encodeRequest,
  encodeResponse,
  findPerson,
  fromDeltas,
  ShareError,
  shareUrl,
  toDeltas,
  type ShareCalendar,
  type ShareRequest,
  type ShareResponse,
} from "./share";
import { emptyState } from "./store";

const utc = (iso: string) => Date.parse(iso);
const H = 3_600_000;
const RANGE = { start: utc("2026-10-12T00:00:00Z"), end: utc("2026-10-19T00:00:00Z") };

async function rejects(p: Promise<unknown>): Promise<ShareError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ShareError);
    return e as ShareError;
  }
  throw new Error("expected a rejection");
}

describe("deltas", () => {
  test("round-trip, normalized", () => {
    const list = [
      { start: RANGE.start + 9 * H, end: RANGE.start + 10 * H },
      { start: RANGE.start + 8 * H, end: RANGE.start + 9 * H }, // adjacent, merged
      { start: RANGE.start + 30 * H, end: RANGE.start + 31.5 * H },
    ];
    const d = toDeltas(list, RANGE.start);
    expect(d).toEqual([480, 120, 1200, 90]);
    expect(fromDeltas(d, RANGE.start)).toEqual([
      { start: RANGE.start + 8 * H, end: RANGE.start + 10 * H },
      { start: RANGE.start + 30 * H, end: RANGE.start + 31.5 * H },
    ]);
  });
});

describe("request links", () => {
  test("round-trip", async () => {
    const req: ShareRequest = {
      title: "Interview — Backend engineer",
      range: RANGE,
      durationMin: 45,
      timeZone: "Europe/Paris",
      slots: [{ start: RANGE.start + 9 * H, end: RANGE.start + 9.75 * H }],
    };
    expect(await decodeRequest(await encodeRequest(req))).toEqual(req);
    const { slots: _omit, ...plain } = req;
    expect(await decodeRequest(await encodeRequest(plain))).toEqual(plain);
  });
});

describe("response links", () => {
  /** A busy week: 15-minute fragments every working day, many preferred blocks. */
  function busyWeek(): ShareResponse {
    const available = [];
    const preferred = [];
    for (let day = 0; day < 5; day++) {
      for (let q = 0; q < 36; q += 3) {
        const start = RANGE.start + day * 24 * H + 8 * H + q * 15 * 60_000;
        available.push({ start, end: start + 30 * 60_000 });
        if (q % 6 === 0) preferred.push({ start, end: start + 15 * 60_000 });
      }
    }
    return {
      name: "Camille Durand-Okafor",
      email: "camille.durand@example.org",
      timeZone: "America/Argentina/Buenos_Aires",
      range: RANGE,
      available,
      preferred,
      title: "Interview — Backend engineer",
    };
  }

  test("round-trip", async () => {
    const res = busyWeek();
    expect(await decodeResponse(await encodeResponse(res))).toEqual(res);
  });

  test("a busy week fits in a URL under 2000 characters", async () => {
    const url = shareUrl("https://slotmatch.maxgfr.fr/", "import", await encodeResponse(busyWeek()));
    expect(url.startsWith("https://slotmatch.maxgfr.fr/#/import?d=")).toBe(true);
    expect(url.length).toBeLessThan(2000);
  });

  test("optional fields are omitted", async () => {
    const res: ShareResponse = { name: "A", timeZone: "UTC", range: RANGE, available: [], preferred: [] };
    expect(await decodeResponse(await encodeResponse(res))).toEqual(res);
  });
});

describe("errors are typed", () => {
  test("garbage", async () => {
    expect((await rejects(decodeResponse("not base64 at all!"))).code).toBe("malformed");
    expect((await rejects(decodeResponse("AAAA"))).code).toBe("malformed");
  });
  test("truncated link", async () => {
    const d = await encodeResponse({ name: "A", timeZone: "UTC", range: RANGE, available: [], preferred: [] });
    expect((await rejects(decodeResponse(d.slice(0, d.length - 6)))).code).toBe("malformed");
  });
  test("wrong kind", async () => {
    const d = await encodeRequest({ title: "x", range: RANGE, durationMin: 30, timeZone: "UTC" });
    expect((await rejects(decodeResponse(d))).code).toBe("kind");
  });
  test("future version", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ v: 99, k: "r" }));
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
    const packed = new Uint8Array(await new Response(stream).arrayBuffer());
    const d = btoa(String.fromCharCode(...packed)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect((await rejects(decodeResponse(d))).code).toBe("version");
  });
});

describe("zones are validated", () => {
  test("an unknown time zone in a response is rejected", async () => {
    const d = await encodeResponse({ name: "A", timeZone: "Mars/Olympus", range: RANGE, available: [], preferred: [] });
    const e = await rejects(decodeResponse(d));
    expect(e.code).toBe("malformed");
    expect(e.message).toContain("time zone");
  });
  test("an unknown time zone in a request is rejected", async () => {
    const d = await encodeRequest({ title: "x", range: RANGE, durationMin: 30, timeZone: "Not/AZone" });
    expect((await rejects(decodeRequest(d))).code).toBe("malformed");
  });
});

describe("applyResponse", () => {
  const bob: Person = {
    id: "bob",
    name: "Bob",
    kind: "member",
    tags: [],
    timeZone: "Europe/Paris",
    weekly: [{ day: 1, startMin: 540, endMin: 1020, level: "available" }],
    exceptions: [
      { id: "old-in", start: RANGE.start + 2 * H, end: RANGE.start + 3 * H, kind: "available", note: "From response link" },
      { id: "old-out", start: RANGE.end + 2 * H, end: RANGE.end + 3 * H, kind: "available" },
      { id: "busy-in", start: RANGE.start + 5 * H, end: RANGE.start + 6 * H, kind: "busy" },
    ],
    busy: [],
    absences: [],
  };
  const answer: ShareResponse = {
    name: "Bob",
    email: "bob@example.com",
    timeZone: "America/New_York",
    range: RANGE,
    available: [{ start: RANGE.start + 9 * H, end: RANGE.start + 11 * H }],
    preferred: [{ start: RANGE.start + 9 * H, end: RANGE.start + 10 * H }],
  };

  test("keeps the person's own zone and weekly hours", () => {
    const out = applyResponse(bob, answer);
    expect(out.timeZone).toBe("Europe/Paris");
    expect(out.weekly).toEqual(bob.weekly);
    expect(out.email).toBe("bob@example.com");
  });

  test("replaces earlier answers inside the range only, keeps busy times", () => {
    const ids = applyResponse(bob, answer).exceptions.map((x) => x.id);
    expect(ids).toContain("old-out");
    expect(ids).toContain("busy-in");
    expect(ids).not.toContain("old-in");
    const kinds = applyResponse(bob, answer).exceptions.filter((x) => x.note === "From response link").map((x) => x.kind);
    expect(kinds).toEqual(["available", "preferred"]);
  });

  test("keeps times added by hand and the part of an earlier answer outside the range", () => {
    const earlier = { kind: "available" as const, note: "From response link" };
    const exceptions: Person["exceptions"] = [
      { id: "by-hand", start: RANGE.start + 2 * H, end: RANGE.start + 3 * H, kind: "available" },
      { id: "first", start: RANGE.start - H, end: RANGE.start + H, ...earlier },
      { id: "last", start: RANGE.end - H, end: RANGE.end + H, ...earlier },
      { id: "around", start: RANGE.start - 3 * H, end: RANGE.end + 3 * H, ...earlier },
    ];
    const out = applyResponse({ ...bob, exceptions }, { ...answer, available: [], preferred: [] }).exceptions;
    expect(out.map((x) => [x.start, x.end])).toEqual([
      [RANGE.start + 2 * H, RANGE.start + 3 * H],
      [RANGE.start - H, RANGE.start],
      [RANGE.end, RANGE.end + H],
      [RANGE.start - 3 * H, RANGE.start],
      [RANGE.end, RANGE.end + 3 * H],
    ]);
    expect(new Set(out.map((x) => x.id)).size).toBe(5);
  });
});

describe("calendar link", () => {
  const person = (id: string, over: Partial<Person> = {}): Person => ({
    id,
    name: id,
    kind: "member",
    tags: ["team"],
    timeZone: "Europe/Paris",
    weekly: [{ day: 0, startMin: 540, endMin: 1020, level: "available" }],
    exceptions: [{ id: `${id}-x`, start: RANGE.start, end: RANGE.start + H, kind: "busy" }],
    busy: [{ start: RANGE.start, end: RANGE.start + H, title: "Private" }],
    absences: [],
    ...over,
  });
  const ana = person("Ana", {
    email: "ana@example.com",
    absences: [
      { id: "in", kind: "vacation", from: "2026-10-14", to: "2026-10-16", fromPm: true, note: "Trip" },
      { id: "out", kind: "sick", from: "2026-11-02", to: "2026-11-02" },
    ],
  });
  const ben = person("Ben");
  const cyd = person("Cyd");
  const meetings: Meeting[] = [
    { id: "m1", title: "Sync", start: RANGE.start - H, end: RANGE.start + H, attendeeIds: ["Ben", "gone"], createdAt: 5 },
    { id: "m2", title: "Later", start: RANGE.end + H, end: RANGE.end + 2 * H, attendeeIds: ["Cyd"], createdAt: 5 },
  ];
  const cal = buildCalendar([ana, ben, cyd], meetings, RANGE, "Team", "Europe/Paris");

  test("only shares absences and meetings inside the range", () => {
    expect(cal.people.map((p) => p.name)).toEqual(["Ana", "Ben"]);
    expect(cal.people[0]!.absences.map((a) => a.id)).toEqual(["in"]);
    expect(cal.meetings).toEqual([{ id: "m1", title: "Sync", start: RANGE.start - H, end: RANGE.start + H, attendees: [1] }]);
    expect(JSON.stringify(cal)).not.toContain("Private");
    expect(JSON.stringify(cal)).not.toContain("weekly");
  });

  test("round-trip", async () => {
    const d = await encodeCalendar(cal);
    expect(await decodeCalendar(d)).toEqual(cal);
    expect(shareUrl("https://x.dev/app/", "calendar-view", d)).toBe(`https://x.dev/app/#/calendar-view?d=${d}`);
  });

  test("rejects other kinds and broken content", async () => {
    const req = await encodeRequest({ title: "x", range: RANGE, durationMin: 30, timeZone: "UTC" });
    expect((await rejects(decodeCalendar(req))).code).toBe("kind");
    const badIndex: ShareCalendar = { ...cal, meetings: [{ ...cal.meetings[0]!, attendees: [7] }] };
    expect((await rejects(decodeCalendar(await encodeCalendar(badIndex)))).message).toContain("meeting");
    const badDate: ShareCalendar = { ...cal, people: [{ ...cal.people[0]!, absences: [{ id: "z", kind: "other", from: "2026-02-30", to: "2026-03-01" }] }] };
    expect((await rejects(decodeCalendar(await encodeCalendar(badDate)))).message).toContain("absence");
  });

  test("applyCalendar matches people, creates the rest, and is idempotent", () => {
    const base = { ...emptyState("UTC"), people: [person("local-ana", { name: "ANA", email: "Ana@Example.com" })] };
    const first = applyCalendar(base, cal, 42);
    expect([first.newPeople, first.absences, first.meetings]).toEqual([1, 1, 1]);
    expect(first.state.people.map((p) => p.name)).toEqual(["ANA", "Ben"]);
    expect(first.state.people[0]!.absences.map((a) => a.id)).toEqual(["in"]);
    const newBen = first.state.people[1]!;
    expect(newBen).toMatchObject({ kind: "member", weekly: [], exceptions: [], busy: [], tags: ["team"] });
    expect(first.state.meetings).toEqual([{ ...meetings[0]!, attendeeIds: [newBen.id], createdAt: 42 }]);
    const again = applyCalendar(first.state, cal, 99);
    expect([again.newPeople, again.absences, again.meetings]).toEqual([0, 0, 0]);
    expect(again.state).toEqual(first.state);
  });

  test("people who share a name stay apart", () => {
    const off = (id: string) => [{ id, kind: "other" as const, from: "2026-10-14", to: "2026-10-14" }];
    const alex = (id: string, email?: string) => person(id, { name: "Alex", email, absences: off(id) });
    const link = (...people: Person[]) => buildCalendar(people, [], RANGE, "Team", "UTC");
    const two = link(alex("x", "x@example.com"), alex("y", "y@example.com"), alex("z"));
    const first = applyCalendar(emptyState("UTC"), two, 42);
    expect(first.state.people.map((p) => [p.email, p.absences.map((a) => a.id)])).toEqual([
      ["x@example.com", ["x"]],
      ["y@example.com", ["y"]],
      [undefined, ["z"]],
    ]);
    expect(applyCalendar(first.state, two, 99).state).toEqual(first.state);
    // Without an email on one side, the name is still enough.
    const known = [person("local", { name: "alex" })];
    expect(applyCalendar({ ...emptyState("UTC"), people: known }, link(alex("x", "x@example.com")), 42).newPeople).toBe(0);
    expect(findPerson([alex("x", "x@example.com")], { name: "Alex", email: "y@example.com" })).toBe(-1);
  });

  test("a link for a part of the team leaves the other attendees in the meeting", () => {
    const sync: Meeting = { id: "m3", title: "Sync", start: RANGE.start, end: RANGE.start + H, attendeeIds: ["Ben", "Ana", "Cyd"], createdAt: 5 };
    const base = { ...emptyState("UTC"), people: [ana, ben, cyd], meetings: [sync] };
    const same = applyCalendar(base, buildCalendar([ana], [sync], RANGE, "Ana only", "UTC"), 42);
    expect([same.state.meetings, same.meetings]).toEqual([[sync], 0]);
    // Ana is in the link, but no longer in the meeting.
    const without = buildCalendar([ana, ben], [{ ...sync, attendeeIds: ["Ben"] }], RANGE, "Without Ana", "UTC");
    expect(applyCalendar(base, without, 42).state.meetings[0]!.attendeeIds).toEqual(["Ben", "Cyd"]);
  });
});

describe("links that would freeze or break the page", () => {
  const req: ShareRequest = { title: "x", range: RANGE, durationMin: 30, timeZone: "UTC" };
  const DAY = 24 * H;

  test("a range out of the calendar or of years is refused", async () => {
    for (const range of [
      { start: 9e14 * 60_000, end: 9e14 * 60_000 + DAY },
      { start: RANGE.start, end: RANGE.start + 3650 * DAY },
    ]) {
      expect((await rejects(decodeRequest(await encodeRequest({ ...req, range })))).code).toBe("malformed");
      const answer = { name: "A", timeZone: "UTC", range, available: [], preferred: [] };
      expect((await rejects(decodeResponse(await encodeResponse(answer)))).code).toBe("malformed");
    }
    const far = { start: 9e14 * 60_000, end: 9e14 * 60_000 + DAY };
    expect((await rejects(decodeCalendar(await encodeCalendar({ title: "x", timeZone: "UTC", range: far, people: [], meetings: [] })))).code).toBe("malformed");
  });

  test("times outside the asked range are left out", async () => {
    const late = { start: RANGE.end - H, end: RANGE.end + 9e6 * DAY };
    const answer = { name: "A", timeZone: "UTC", range: RANGE, available: [late], preferred: [late] };
    const inside = [{ start: RANGE.end - H, end: RANGE.end }];
    expect(await decodeResponse(await encodeResponse(answer))).toMatchObject({ available: inside, preferred: inside });
    expect((await decodeRequest(await encodeRequest({ ...req, slots: [late] }))).slots).toEqual(inside);
  });
});

test("two people of the same name stay two when their calendars come one after the other", () => {
  const alex = (id: string, email?: string): Person => ({
    id,
    name: "Alex",
    ...(email ? { email } : {}),
    kind: "member",
    tags: [],
    timeZone: "UTC",
    weekly: [],
    exceptions: [],
    busy: [],
    absences: [{ id: `${id}-away`, kind: "vacation", from: "2026-10-13", to: "2026-10-13" }],
  });
  const link = (p: Person) => buildCalendar([p], [], RANGE, "Team", "UTC");
  const known = { ...emptyState("UTC"), people: [{ ...alex("local"), absences: [] }] };
  const first = applyCalendar(known, link(alex("a", "a@example.com")), 42).state;
  const second = applyCalendar(first, link(alex("b", "b@example.com")), 42);
  expect(second.newPeople).toBe(1);
  expect(second.state.people.map((p) => [p.email, p.absences.map((a) => a.id)])).toEqual([
    ["a@example.com", ["a-away"]],
    ["b@example.com", ["b-away"]],
  ]);
});

describe("long texts", () => {
  const long = "é".repeat(500);

  test("a long title or name is cut, not refused by the person who opens the link", async () => {
    const req = { title: long, range: RANGE, durationMin: 30, timeZone: "UTC" };
    expect((await decodeRequest(await encodeRequest(req))).title).toBe(long.slice(0, 200));
    const res = { name: long, title: long, timeZone: "UTC", range: RANGE, available: [], preferred: [] };
    expect((await decodeResponse(await encodeResponse(res))).name).toHaveLength(200);
  });

  test("a long absence note does not make the whole calendar unreadable", async () => {
    const person: Person = {
      id: "p",
      name: "Alice",
      kind: "member",
      tags: [long],
      timeZone: "UTC",
      weekly: [],
      exceptions: [],
      busy: [],
      absences: [{ id: "a", kind: "other", from: "2026-10-13", to: "2026-10-13", note: long }],
    };
    const meeting: Meeting = { id: "m", title: long, start: RANGE.start, end: RANGE.start + H, attendeeIds: ["p"], createdAt: 0 };
    const cal = buildCalendar([person], [meeting], RANGE, long, "UTC");
    expect(await decodeCalendar(await encodeCalendar(cal))).toEqual(cal);
    expect(cal.people[0]!.absences[0]!.note).toHaveLength(200);
  });

  test("opening one's own calendar link does not shorten the notes and titles kept here", async () => {
    const person: Person = {
      id: "p",
      name: "Alice",
      kind: "member",
      tags: [],
      timeZone: "UTC",
      weekly: [],
      exceptions: [],
      busy: [],
      absences: [{ id: "a", kind: "other", from: "2026-10-13", to: "2026-10-13", note: long }],
    };
    const meeting: Meeting = { id: "m", title: long, start: RANGE.start, end: RANGE.start + H, attendeeIds: ["p"], createdAt: 0 };
    const state = { ...emptyState("UTC"), people: [person], meetings: [meeting] };
    const cal = await decodeCalendar(await encodeCalendar(buildCalendar([person], [meeting], RANGE, "Team", "UTC")));
    expect(applyCalendar(state, cal, 42)).toEqual({ state, newPeople: 0, absences: 0, meetings: 0 });
    // Words changed by the sender still arrive.
    cal.meetings[0]!.title = "Renamed";
    expect(applyCalendar(state, cal, 42).state.meetings[0]!.title).toBe("Renamed");
  });
});
