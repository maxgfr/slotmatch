import type { Interval, Ms } from "../core/model";
import { fmtDay, fmtDuration, fmtSlot, fmtTime } from "./state";

const city = (tz: string) => tz.split("/").pop()!.replace(/_/g, " ");

function inZone(start: Ms, end: Ms, tz: string, home: string): string {
  const sameDay = fmtDay(start, tz) === fmtDay(start, home);
  return sameDay ? `${fmtTime(start, tz)}–${fmtTime(end, tz)}` : fmtSlot(start, end, tz);
}

/**
 * The proposed times as text for a mail or a chat, in date order: the time in `timeZone`, then in the other zones
 * where the clock differs. No name is written, so it can go to anyone.
 */
export function proposalText(slots: readonly Interval[], timeZone: string, otherZones: readonly string[], title = ""): string {
  const sorted = [...slots].sort((a, b) => a.start - b.start);
  const first = sorted[0];
  if (!first) return "";
  const lines = sorted.map(({ start, end }) => {
    const elsewhere = new Map<string, string[]>();
    for (const tz of new Set([timeZone, ...otherZones])) {
      const time = inZone(start, end, tz, timeZone);
      elsewhere.set(time, [...(elsewhere.get(time) ?? []), city(tz)]);
    }
    const [here, ...others] = [...elsewhere].map(([time, cities]) => `${time} ${cities.join(", ")}`);
    return `- ${fmtDay(start, timeZone)}, ${here}${others.length ? ` (${others.join("; ")})` : ""}`;
  });
  const length = fmtDuration(Math.round((first.end - first.start) / 60_000));
  return `${title.trim() ? `${title.trim()}: possible times` : "Possible times"} (${length})\n\n${lines.join("\n")}\n`;
}
