import { describe, expect, it } from "vitest";

import { displayName, sideText, toChunks, toFileChange, toHistoryUpdate, toLabel, touches } from "../src/history.js";

const USER = { first_name: "Ada", last_name: "Lovelace", email: "ada@example.org", id: "u1" };

describe("history mapping", () => {
  it("names users by full name, then email, then 'unknown'", () => {
    expect(displayName(USER)).toBe("Ada Lovelace");
    expect(displayName({ email: "x@y.z" })).toBe("x@y.z");
    expect(displayName({ first_name: "Solo" })).toBe("Solo");
    expect(displayName({})).toBe("unknown");
  });

  it("maps a raw entry: times, users, origin, file operations and labels", () => {
    const u = toHistoryUpdate({
      fromV: 306,
      toV: 309,
      meta: { users: [USER], start_ts: 1792332471726, end_ts: 1792332471883, origin: { kind: "upload" } },
      pathnames: ["main.tex"],
      project_ops: [
        { add: { pathname: "new.png" } },
        { remove: { pathname: "old.tex" } },
        { rename: { pathname: "a.tex", newPathname: "b.tex" } },
      ],
      labels: [{ id: "l1", comment: "v1", version: 309, user_display_name: "Ada Lovelace", created_at: "2026-10-18T14:10:26.140Z" }],
    });
    expect(u).toEqual({
      fromVersion: 306,
      toVersion: 309,
      start: "2026-10-18T14:07:51.726Z",
      end: "2026-10-18T14:07:51.883Z",
      users: ["Ada Lovelace"],
      origin: "upload",
      edited: ["main.tex"],
      added: ["new.png"],
      removed: ["old.tex"],
      renamed: [{ from: "a.tex", to: "b.tex" }],
      labels: [{ id: "l1", comment: "v1", version: 309, user: "Ada Lovelace", createdAt: "2026-10-18T14:10:26.140Z" }],
    });
  });

  it("tolerates sparse entries", () => {
    const u = toHistoryUpdate({ fromV: 1, toV: 2 });
    expect([u.users, u.edited, u.added, u.labels, u.origin, u.start]).toEqual([[], [], [], [], undefined, ""]);
    expect(toLabel({ id: "x", comment: "c", version: 3 }).user).toBeUndefined();
  });

  it("knows which entries touched a file", () => {
    const u = toHistoryUpdate({
      fromV: 1,
      toV: 2,
      pathnames: ["a.tex"],
      project_ops: [{ add: { pathname: "b.tex" } }, { remove: { pathname: "c.tex" } }, { rename: { pathname: "d.tex", newPathname: "e.tex" } }],
    });
    for (const p of ["a.tex", "b.tex", "c.tex", "d.tex", "e.tex"]) expect(touches(u, p), p).toBe(true);
    expect(touches(u, "z.tex")).toBe(false);
  });

  it("maps file-tree changes", () => {
    expect(toFileChange({ pathname: "a", operation: "renamed", newPathname: "b" })).toEqual({ path: "a", operation: "renamed", newPath: "b" });
  });
});

describe("diff chunks", () => {
  const raw = [
    { u: "version " },
    { i: "two\nsecond li", meta: { users: [USER] } },
    { d: "o", meta: { users: [USER] } },
    { u: "ne\n" },
  ];

  it("types the chunks and names the authors", () => {
    const c = toChunks(raw);
    expect(c.map((x) => x.type)).toEqual(["unchanged", "added", "removed", "unchanged"]);
    expect(c[1].users).toEqual(["Ada Lovelace"]);
    expect(c[0].text).toBe("version ");
  });

  it("rebuilds either side of the diff", () => {
    expect(sideText(raw, "to")).toBe("version two\nsecond line\n");
    expect(sideText(raw, "from")).toBe("version one\n");
  });

  it("shortens long unchanged stretches, keeping context only next to changes", () => {
    const big = "x".repeat(1000);
    const [first, , last] = toChunks([{ u: big }, { i: "NEW" }, { u: big }], 10);
    expect(first.text).toBe(`\n…[990 unchanged characters]…\n${"x".repeat(10)}`); // only the tail touches the change
    expect(last.text).toBe(`${"x".repeat(10)}\n…[990 unchanged characters]…\n`);
  });

  it("leaves short stretches alone, and everything alone with context -1", () => {
    expect(toChunks([{ u: "short" }, { i: "x" }], 10)[0].text).toBe("short");
    const big = "y".repeat(500);
    expect(toChunks([{ u: big }, { i: "x" }], -1)[0].text).toBe(big);
  });

  it("an unchanged whole file (no changes) is kept up to the limit and shortened beyond it", () => {
    expect(toChunks([{ u: "z".repeat(10) }], 80)[0].text).toBe("z".repeat(10));
    expect(toChunks([{ u: "z".repeat(1000) }], 80)[0].text).toBe("\n…[1000 unchanged characters]…\n");
  });
});
