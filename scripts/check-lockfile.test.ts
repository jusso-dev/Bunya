import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { lockfileProblems } from "./check-lockfile.mjs";

const entry = "  '@babel/code-frame@7.29.20':\n    dependencies:\n      js-tokens: 4.0.0\n";

describe("lockfileProblems", () => {
  it("accepts the committed lockfile", () => {
    expect(lockfileProblems(readFileSync("pnpm-lock.yaml", "utf8"))).toEqual([]);
  });

  it("reports an entry left in twice by a textual merge", () => {
    expect(lockfileProblems(`snapshots:\n\n${entry}\n${entry}`)).toEqual([
      "line 7: duplicate key \"@babel/code-frame@7.29.20\" (first defined on line 3)",
    ]);
  });

  it("reports duplicates in nested mappings", () => {
    expect(lockfileProblems("a:\n  b:\n    c: 1\n    c: 2\n")).toEqual([
      "line 4: duplicate key \"c\" (first defined on line 3)",
    ]);
  });

  it("allows the same key in different mappings", () => {
    expect(lockfileProblems(`packages:\n\n${entry}\nsnapshots:\n\n${entry}`)).toEqual([]);
  });

  it("ignores text in block scalars, then carries on checking", () => {
    const text = "a:\n  deprecated: |-\n    Note: one\n\n    Note: two\n  b: 1\n";
    expect(lockfileProblems(text)).toEqual([]);
    expect(lockfileProblems(`${text}  b: 2\n`)).toEqual(["line 7: duplicate key \"b\" (first defined on line 6)"]);
  });

  it("reports conflict markers", () => {
    expect(lockfileProblems("a: 1\n<<<<<<< HEAD\nb: 1\n")).toEqual(["line 2: unresolved merge conflict marker"]);
  });
});
