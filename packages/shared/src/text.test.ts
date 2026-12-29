import { expect, test } from "bun:test";

import { splitText, splitWithFooter } from "./text.ts";

test("a sentence ending just beyond the limit stays in the next chunk", () => {
  for (const punctuation of [".", "!", "?"]) {
    const chunks = splitWithFooter(`abc${punctuation} d`, "f", 3);
    expect(chunks[0]).toBe("abc");
    expect(chunks.every((part) => part.length <= 3)).toBe(true);
    expect(chunks.join("").replaceAll(" ", "")).toBe(`abc${punctuation}df`);
  }
  expect(splitText(`${"x".repeat(1900)}. d`)).toEqual(["x".repeat(1900), ". d"]);
});

test("impossible chunk sizes fail immediately and never split a surrogate pair", () => {
  expect(() => splitText("😀", 1)).toThrow("cannot fit this code point");
  expect(() => splitText("x", 0)).toThrow("positive integer");
  expect(() => splitText("x", -1)).toThrow("positive integer");
  expect(splitText("x😀", 2)).toEqual(["x", "😀"]);
  expect(splitWithFooter("x", "ff", 2)).toEqual(["x", "ff"]);
  expect(splitWithFooter("😀", "f", 2)).toEqual(["😀", "f"]);
  expect(splitWithFooter("x", "ffff", 2)).toEqual(["x", "ff", "ff"]);
});
