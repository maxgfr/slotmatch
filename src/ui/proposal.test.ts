import { expect, test } from "bun:test";
import { proposalText } from "./proposal";

const slot = (iso: string, min = 45) => ({ start: Date.parse(iso), end: Date.parse(iso) + min * 60_000 });

test("the times are copied in date order, each in the zones of who attends", () => {
  const slots = [slot("2026-10-20T13:00:00Z"), slot("2026-10-19T12:30:00Z")];
  expect(proposalText(slots, "Europe/Paris", ["America/New_York", "Europe/Berlin", "Europe/Paris"], " Interview ")).toBe(
    [
      "Interview: possible times (45 min)",
      "",
      "- Mon 19 Oct, 14:30–15:15 Paris, Berlin (08:30–09:15 New York)",
      "- Tue 20 Oct, 15:00–15:45 Paris, Berlin (09:00–09:45 New York)",
      "",
    ].join("\n"),
  );
});

test("a zone where it is already another day says which one", () => {
  expect(proposalText([slot("2026-10-19T16:00:00Z", 60)], "Europe/Paris", ["Asia/Tokyo"])).toBe(
    "Possible times (1 h)\n\n- Mon 19 Oct, 18:00–19:00 Paris (Tue 20 Oct, 01:00–02:00 Tokyo)\n",
  );
});

test("without a time there is nothing to copy", () => {
  expect(proposalText([], "UTC", [])).toBe("");
});
