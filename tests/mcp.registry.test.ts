import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALIAS_WORDS } from "../src/mcp/wordlist.js";
import { PromptContainsAliasError, assertPromptClean, findAliasLeaks } from "../src/mcp/guard.js";
import { AliasDeadError, AliasRegistry, AliasUnknownError, isUuid, normalizeRef } from "../src/mcp/registry.js";

const P1 = "project-one";
const P2 = "project-two";
const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WORDS = ["alpha", "bravo", "cobalt", "delta"] as const; // tiny list => exact behaviour

describe("word list", () => {
  it("is unique, lowercase, alphabetic, and large enough for a ~1000-item project", () => {
    expect(new Set(ALIAS_WORDS).size).toBe(ALIAS_WORDS.length);
    expect(ALIAS_WORDS.every((w) => /^[a-z]{4,9}$/.test(w))).toBe(true);
    expect(ALIAS_WORDS.length).toBeGreaterThan(900);
  });

  it("contains no obviously visual words that would bleed into prompts", () => {
    const banned = ["otter", "castle", "forest", "blue", "sunset", "camera", "narrative", "drama"];
    for (const word of banned) expect(ALIAS_WORDS).not.toContain(word);
  });
});

describe("AliasRegistry allocation", () => {
  it("gives stable aliases and reuses the same one for the same media", () => {
    const reg = new AliasRegistry({ words: WORDS });
    const a = reg.aliasFor(P1, U(1));
    const b = reg.aliasFor(P1, U(2));
    expect(a).not.toBe(b);
    expect(reg.aliasFor(P1, U(1))).toBe(a);
    expect(reg.peekAlias(P1, U(2))).toBe(b);
  });

  it("is case-insensitive about UUIDs", () => {
    const reg = new AliasRegistry({ words: WORDS });
    expect(reg.aliasFor(P1, U(1).toUpperCase())).toBe(reg.aliasFor(P1, U(1)));
  });

  it("keeps projects isolated: the same media gets independent tables", () => {
    const reg = new AliasRegistry({ words: WORDS });
    reg.aliasFor(P1, U(1));
    const second = reg.aliasFor(P2, U(2));
    // P2's first allocation starts from its own cursor, so it reuses the first word.
    expect(second).toBe("alpha");
    expect(() => reg.resolve(P2, "bravo")).toThrow(AliasUnknownError);
  });

  it("hands out words round-robin and does not recycle a freed word immediately", () => {
    const reg = new AliasRegistry({ words: WORDS });
    const [a1, a2] = [reg.aliasFor(P1, U(1)), reg.aliasFor(P1, U(2))]; // alpha, bravo
    expect([a1, a2]).toEqual(["alpha", "bravo"]);
    // media 1 disappears from Flow; media 2 remains
    reg.reconcile(P1, [U(2)], { complete: true });
    // next allocation continues the lap (cobalt), it must NOT jump back to the freed "alpha"
    expect(reg.aliasFor(P1, U(3))).toBe("cobalt");
    expect(reg.aliasFor(P1, U(4))).toBe("delta");
    // after a full lap the cursor reaches the tombstoned "alpha" and recycles it
    expect(reg.aliasFor(P1, U(5))).toBe("alpha");
  });

  it("falls back to word-word compounds only when every single word is live, and stays unique", () => {
    const reg = new AliasRegistry({ words: WORDS });
    const aliases: string[] = [];
    for (let i = 1; i <= 10; i++) aliases.push(reg.aliasFor(P1, U(i)));
    expect(aliases.slice(0, 4)).toEqual([...WORDS]);
    expect(aliases.slice(4).every((a) => /^[a-z]+-[a-z]+$/.test(a))).toBe(true);
    expect(new Set(aliases).size).toBe(aliases.length);
    // compounds never pair a word with itself
    for (const a of aliases.slice(4)) {
      const [x, y] = a.split("-");
      expect(x).not.toBe(y);
    }
  });

  it("prefers freed single words over compounds once media are evicted", () => {
    const reg = new AliasRegistry({ words: WORDS });
    for (let i = 1; i <= 4; i++) reg.aliasFor(P1, U(i)); // all single words live
    reg.reconcile(P1, [U(1), U(2)], { complete: true }); // 3 and 4 evicted
    const next = reg.aliasFor(P1, U(5));
    expect(next).not.toContain("-");
  });
});

describe("AliasRegistry resolve", () => {
  it("resolves aliases case-insensitively, with an optional leading @, and passes UUIDs through", () => {
    const reg = new AliasRegistry({ words: WORDS });
    const alias = reg.aliasFor(P1, U(1));
    expect(reg.resolve(P1, alias.toUpperCase())).toBe(U(1));
    expect(reg.resolve(P1, ` @${alias} `)).toBe(U(1));
    expect(reg.resolve(P1, U(99))).toBe(U(99)); // raw ids are accepted as-is
  });

  it("distinguishes unknown aliases from evicted ones", () => {
    const reg = new AliasRegistry({ words: WORDS });
    const alias = reg.aliasFor(P1, U(1));
    reg.reconcile(P1, [], { complete: true });
    expect(() => reg.resolve(P1, alias)).toThrow(AliasDeadError);
    expect(() => reg.resolve(P1, "nonsense")).toThrow(AliasUnknownError);
  });

  it("revives an alias if the media reappears", () => {
    const reg = new AliasRegistry({ words: WORDS });
    const alias = reg.aliasFor(P1, U(1));
    reg.reconcile(P1, [], { complete: true });
    reg.reconcile(P1, [U(1)], { complete: true });
    expect(reg.resolve(P1, alias)).toBe(U(1));
  });
});

describe("AliasRegistry reconcile", () => {
  it("reports newly added and newly dead media", () => {
    const reg = new AliasRegistry({ words: WORDS });
    const first = reg.reconcile(P1, [U(1), U(2), U(2)], { complete: true });
    expect(first.added.map((a) => a.uuid)).toEqual([U(1), U(2)]); // duplicates collapse
    const second = reg.reconcile(P1, [U(2), U(3)], { complete: true });
    expect(second.added.map((a) => a.uuid)).toEqual([U(3)]);
    expect(second.died).toEqual([first.added[0].alias]);
  });

  it("never marks media dead on a partial scan", () => {
    const reg = new AliasRegistry({ words: WORDS });
    const alias = reg.aliasFor(P1, U(1));
    const result = reg.reconcile(P1, [U(2)], { complete: false });
    expect(result.died).toEqual([]);
    expect(reg.resolve(P1, alias)).toBe(U(1));
  });

  it("exposes live aliases for the prompt guard, excluding dead ones", () => {
    const reg = new AliasRegistry({ words: WORDS });
    const a = reg.aliasFor(P1, U(1));
    const b = reg.aliasFor(P1, U(2));
    reg.reconcile(P1, [U(2)], { complete: true });
    expect([...reg.liveAliases(P1)]).toEqual([b]);
    expect(reg.liveAliases(P1).has(a)).toBe(false);
    expect(reg.liveAliases("unknown-project").size).toBe(0);
  });
});

describe("AliasRegistry persistence", () => {
  it("survives a restart with identical mappings, cursors and tombstones", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gflow-reg-"));
    const filePath = join(dir, "nested", "registry.json");

    const one = new AliasRegistry({ words: WORDS, filePath });
    const a = one.aliasFor(P1, U(1));
    const b = one.aliasFor(P1, U(2));
    one.reconcile(P1, [U(2)], { complete: true });

    const two = new AliasRegistry({ words: WORDS, filePath });
    expect(two.peekAlias(P1, U(1))).toBe(a);
    expect(two.resolve(P1, b)).toBe(U(2));
    expect(() => two.resolve(P1, a)).toThrow(AliasDeadError);
    // the cursor persisted too: next allocation continues the lap
    expect(two.aliasFor(P1, U(3))).toBe("cobalt");

    expect(JSON.parse(await readFile(filePath, "utf8")).version).toBe(1);
  });

  it("starts fresh from a corrupt file instead of crashing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gflow-reg-"));
    const filePath = join(dir, "registry.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(filePath, "{not json", "utf8");
    const reg = new AliasRegistry({ words: WORDS, filePath });
    expect(reg.aliasFor(P1, U(1))).toBe("alpha");
  });
});

describe("ref helpers", () => {
  it("normalizes and detects UUIDs", () => {
    expect(normalizeRef(" @WreN ")).toBe("wren");
    expect(isUuid(U(7))).toBe(true);
    expect(isUuid("wren")).toBe(false);
  });
});

describe("prompt guard", () => {
  const live = new Set(["ledger", "wren-ledger"]);

  it("flags standalone alias words in prompt text, case-insensitively", () => {
    expect(findAliasLeaks("use the Ledger as a reference", live)).toEqual(["ledger"]);
  });

  it("flags compound aliases as one unit", () => {
    expect(findAliasLeaks("shot like wren-ledger please", live)).toEqual(["wren-ledger"]);
  });

  it("does not flag substrings or unrelated words", () => {
    expect(findAliasLeaks("a ledgerlike pattern, wren sings", live)).toEqual([]);
  });

  it("deduplicates repeated hits and ignores everything when no aliases are live", () => {
    expect(findAliasLeaks("ledger ledger LEDGER", live)).toEqual(["ledger"]);
    expect(findAliasLeaks("ledger", new Set())).toEqual([]);
  });

  it("assertPromptClean throws a helpful error unless forced", () => {
    expect(() => assertPromptClean("draw the ledger", live)).toThrow(PromptContainsAliasError);
    expect(() => assertPromptClean("draw the ledger", live, true)).not.toThrow();
    expect(() => assertPromptClean("draw a quiet harbor", live)).not.toThrow();
    try {
      assertPromptClean("ledger", live);
    } catch (error) {
      expect((error as PromptContainsAliasError).aliases).toEqual(["ledger"]);
      expect((error as Error).message).toContain("force=true");
    }
  });
});
