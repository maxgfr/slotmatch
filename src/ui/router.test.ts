import { expect, test } from "bun:test";
import { parseHash } from "./router";

test("an address with a lone % still opens", () => {
  expect(parseHash("#/people/%").path).toEqual(["people", "%"]);
  expect(parseHash("#/people/a%20b?d=1").path).toEqual(["people", "a b"]);
});
