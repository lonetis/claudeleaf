import { describe, it, expect } from "vitest";

import { SessionManager } from "../src/auth.js";
import { OverleafClient } from "../src/client.js";
import { Config } from "../src/config.js";
import {
  DocumentNotFoundError,
  EditConflictError,
  EditError,
  NotTransmittedError,
  ProjectNotFoundError,
  TrackedChangeConflictError,
} from "../src/errors.js";
import * as ot from "../src/ot.js";
import { ProjectSession } from "../src/session.js";

const DOC_ID = "doc1";

/** A minimal stand-in for RealtimeConnection backed by an in-memory document. */
class FakeRealtime {
  text: string;
  version: number;
  generation = 1;
  isConnected = true;
  isFatal = false;
  failNext = 0; // throw NotTransmittedError on the next N applyOtUpdate sends
  confirm = true; // whether to deliver the op-less confirmation
  applies = 0;
  ranges: unknown = undefined; // ranges object returned alongside a joinDoc ack
  joinError: unknown = null; // non-null puts an error in the ack's error slot
  private handlers: ((name: string, args: unknown[]) => void)[] = [];

  constructor(text: string, version = 0) {
    this.text = text;
    this.version = version;
  }

  addHandler(handler: (name: string, args: unknown[]) => void): void {
    this.handlers.push(handler);
  }

  async waitUntilConnected(): Promise<void> {}

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async emit(name: string, args?: any[]): Promise<unknown[]> {
    if (name === "joinDoc") {
      if (this.joinError !== null) return [this.joinError];
      // The server returns lines as a byte-view (UTF-8 bytes as Latin-1 units).
      const byteView = Buffer.from(this.text, "utf8").toString("latin1");
      // Ranges ride along after the version, in a slot that has moved between server versions.
      return this.ranges === undefined
        ? [null, byteView.split("\n"), this.version]
        : [null, byteView.split("\n"), this.version, [], this.ranges, "sharejs-text-ot"];
    }
    if (name === "applyOtUpdate") {
      const [docId, update] = args as [string, { op: ot.Op; v: number }];
      if (this.failNext > 0) {
        this.failNext--;
        throw new NotTransmittedError("simulated drop before send");
      }
      this.text = ot.applyOp(this.text, update.op); // codepoint offsets + real text
      this.applies++;
      const appliedV = update.v;
      this.version = appliedV + 1;
      if (this.confirm) for (const h of this.handlers) h("otUpdateApplied", [{ doc: docId, v: appliedV }]);
      return [];
    }
    return [];
  }
}

function makeSession(text: string, version = 0, requestTimeout = 1): { session: ProjectSession; fake: FakeRealtime } {
  const cfg = new Config();
  cfg.requestTimeout = requestTimeout;
  cfg.connectTimeout = 1;
  const session = new ProjectSession(cfg, new SessionManager(cfg), "p".repeat(24), "Test Project");
  const fake = new FakeRealtime(text, version);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (session as any).rt = fake;
  fake.addHandler((name, args) => (session as unknown as { onEvent(n: string, a: unknown[]): void }).onEvent(name, args));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (session as any).entities = [{ id: DOC_ID, name: "main.tex", path: "main.tex", type: "doc", folderId: "root" }];
  // No network: the signed-in user is unknown unless a test says otherwise.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (session as any).rest = { currentUserId: async () => null };
  return { session, fake };
}

describe("op-builders", () => {
  it("append", async () => {
    const { session, fake } = makeSession("hello");
    await session.append("main.tex", "world");
    expect(fake.text).toBe("hello\nworld");
  });
  it("insertAt", async () => {
    const { session, fake } = makeSession("hello world");
    await session.insertAt("main.tex", 5, " big");
    expect(fake.text).toBe("hello big world");
  });
  it("insert at line/column", async () => {
    const { session, fake } = makeSession("a\nb\nc");
    await session.insert("main.tex", 1, 0, "X");
    expect(fake.text).toBe("a\nXb\nc");
  });
  it("deleteRange", async () => {
    const { session, fake } = makeSession("hello world");
    await session.deleteRange("main.tex", 0, 6);
    expect(fake.text).toBe("world");
  });
  it("replaceRange", async () => {
    const { session, fake } = makeSession("hello world");
    await session.replaceRange("main.tex", 0, 5, "HELLO");
    expect(fake.text).toBe("HELLO world");
  });
  it("replaceText all and count", async () => {
    let m = makeSession("a a a");
    expect(await m.session.replaceText("main.tex", "a", "b")).toBe(3);
    expect(m.fake.text).toBe("b b b");
    m = makeSession("a a a");
    expect(await m.session.replaceText("main.tex", "a", "b", 2)).toBe(2);
    expect(m.fake.text).toBe("b b a");
  });
  it("setText", async () => {
    const { session, fake } = makeSession("old content here");
    await session.setText("main.tex", "completely new");
    expect(fake.text).toBe("completely new");
  });
  it("deleteLines", async () => {
    const { session, fake } = makeSession("one\ntwo\nthree");
    await session.deleteLines("main.tex", 1, 1);
    expect(fake.text).toBe("one\nthree");
  });
  it("version increments", async () => {
    const { session, fake } = makeSession("x", 5);
    const doc = await session.append("main.tex", "y");
    expect(doc.version).toBe(6);
    expect(fake.version).toBe(6);
  });
});

describe("encoding / positions", () => {
  it("uses codepoint offsets (insert after é is p=1)", async () => {
    const { session, fake } = makeSession("é");
    let capturedOp: ot.Op | undefined;
    const orig = fake.emit.bind(fake);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fake.emit = async (name: string, args?: any[]) => {
      if (name === "applyOtUpdate") capturedOp = (args as [string, { op: ot.Op }])[1].op;
      return orig(name, args);
    };
    await session.insertAt("main.tex", 1, "X");
    expect(capturedOp).toEqual([{ p: 1, i: "X" }]);
    expect(fake.text).toBe("éX");
  });
  it("edits around accented text", async () => {
    const { session, fake } = makeSession("café résumé");
    await session.insertAt("main.tex", 4, "!");
    expect(fake.text).toBe("café! résumé");
    await session.replaceText("main.tex", "café", "tea");
    expect(fake.text).toBe("tea! résumé");
  });
  it("joinDoc decodes the byte-view", async () => {
    const { session } = makeSession("naïve café");
    expect(await session.readDocument("main.tex")).toBe("naïve café");
  });
});

describe("track changes (review mode)", () => {
  /** Capture the update object sent on the next applyOtUpdate. */
  function captureUpdate(fake: FakeRealtime): () => Record<string, unknown> | undefined {
    let captured: Record<string, unknown> | undefined;
    const orig = fake.emit.bind(fake);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fake.emit = async (name: string, args?: any[]) => {
      if (name === "applyOtUpdate") captured = (args as [string, Record<string, unknown>])[1];
      return orig(name, args);
    };
    return () => captured;
  }

  it("attaches meta.tc with an 18-hex seed when trackChanges is set", async () => {
    const { session, fake } = makeSession("hello world");
    const get = captureUpdate(fake);
    await session.insertAt("main.tex", 5, " big", { trackChanges: true });
    const meta = get()?.meta as { tc?: string } | undefined;
    expect(meta?.tc).toMatch(/^[0-9a-f]{18}$/);
    expect(fake.text).toBe("hello big world"); // snapshot still applies as normal
  });

  it("omits meta by default (direct edit)", async () => {
    const { session, fake } = makeSession("hello world");
    const get = captureUpdate(fake);
    await session.insertAt("main.tex", 5, " big");
    expect(get()?.meta).toBeUndefined();
  });

  it("uses a fresh seed per submitted edit", async () => {
    const { session, fake } = makeSession("a a a");
    const seeds = new Set<string>();
    const orig = fake.emit.bind(fake);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fake.emit = async (name: string, args?: any[]) => {
      if (name === "applyOtUpdate") {
        const m = (args as [string, { meta?: { tc?: string } }])[1].meta;
        if (m?.tc) seeds.add(m.tc);
      }
      return orig(name, args);
    };
    await session.append("main.tex", "x", { trackChanges: true });
    await session.append("main.tex", "y", { trackChanges: true });
    expect(seeds.size).toBe(2);
  });
});

describe("comments", () => {
  it("addComment sends a text-neutral comment op and posts the thread message", async () => {
    const { session, fake } = makeSession("The quick brown fox");
    const posted: { threadId: string; content: string }[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).rest = { postThreadMessage: async (threadId: string, content: string) => void posted.push({ threadId, content }) };

    let capturedOp: ot.Op | undefined;
    const orig = fake.emit.bind(fake);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fake.emit = async (name: string, args?: any[]) => {
      if (name === "applyOtUpdate") capturedOp = (args as [string, { op: ot.Op }])[1].op;
      return orig(name, args);
    };

    const c = await session.addComment("main.tex", 10, 19, "which fox?");
    expect(capturedOp).toEqual([{ p: 10, c: "brown fox", t: c.threadId }]);
    expect(fake.text).toBe("The quick brown fox"); // text unchanged by the comment
    expect(c.threadId).toMatch(/^[0-9a-f]{24}$/);
    expect(posted).toEqual([{ threadId: c.threadId, content: "which fox?" }]);
    expect(c.text).toBe("brown fox");
    expect(c).toMatchObject({ offset: 10, line: 0, column: 10, resolved: false });
  });

  it("addComment rejects an empty range", async () => {
    const { session } = makeSession("abc");
    await expect(session.addComment("main.tex", 1, 1, "hi")).rejects.toBeInstanceOf(EditError);
  });

  it("addComment rejects an empty message", async () => {
    const { session } = makeSession("abc");
    await expect(session.addComment("main.tex", 0, 3, "")).rejects.toBeInstanceOf(EditError);
  });

  it("addComment posts the message before anchoring, so a failed post leaves no anchor", async () => {
    const { session, fake } = makeSession("The quick brown fox");
    const order: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).rest = {
      postThreadMessage: async () => {
        order.push("post");
        throw new Error("session expired");
      },
    };
    const orig = fake.emit.bind(fake);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fake.emit = async (name: string, args?: any[]) => {
      if (name === "applyOtUpdate") order.push("anchor");
      return orig(name, args);
    };
    await expect(session.addComment("main.tex", 10, 19, "which fox?")).rejects.toThrow("session expired");
    // An orphan anchor would be permanent (no delete-thread route); an orphan thread is invisible.
    expect(order).toEqual(["post"]);
  });

  it("addComment reports the offset it actually anchored at", async () => {
    const { session } = makeSession("The quick brown fox");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).rest = { postThreadMessage: async () => {} };
    const c = await session.addComment("main.tex", 4, 9, "x");
    expect(c).toMatchObject({ offset: 4, line: 0, column: 4, text: "quick" });
  });

  it("listComments raises when the join fails instead of reporting no comments", async () => {
    const { session, fake } = makeSession("hello");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).rest = { getThreads: async () => ({}) };
    await session.readDocument("main.tex"); // join once while healthy
    fake.joinError = { message: "joinLeaveEpoch mismatch" };
    await expect(session.listComments("main.tex")).rejects.toThrow(/joinDoc failed/);
  });

  it("listComments surfaces a threads failure rather than reporting empty threads", async () => {
    const { session, fake } = makeSession("hello world");
    fake.ranges = { comments: [{ id: "t1", op: { p: 0, c: "hello", t: "t1" } }] };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).rest = { getThreads: async () => { throw new Error("401"); } };
    await expect(session.listComments("main.tex")).rejects.toThrow("401");
  });

  it("listComments merges anchors with threads and skips uninterpretable ranges", async () => {
    const { session, fake } = makeSession("hello world");
    fake.ranges = {
      comments: [
        { id: "t1", op: { p: 6, c: "world", t: "t1" } },
        { id: "broken" }, // no op -> cannot be placed, must not surface as offset 0
      ],
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).rest = {
      getThreads: async () => ({
        t1: { messages: [{ content: "why?", user: { first_name: "ada", email: "a@b.c" } }], resolved: true },
      }),
    };
    const list = await session.listComments("main.tex");
    expect(list).toEqual([
      {
        threadId: "t1",
        text: "world",
        offset: 6,
        line: 0,
        column: 6,
        resolved: true,
        messages: [{ content: "why?", author: "ada", email: "a@b.c", timestamp: undefined }],
      },
    ]);
  });

  describe("resolving and reopening", () => {
    function withThreads(state: Record<string, boolean>) {
      const { session, fake } = makeSession("hello world again");
      fake.ranges = {
        comments: [
          { id: "t1", op: { p: 0, c: "hello", t: "t1" } },
          { id: "t2", op: { p: 6, c: "world", t: "t2" } },
        ],
      };
      const sent: { docId: string; threadId: string; resolved: boolean }[] = [];
      let failOn: string | null = null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (session as any).rest = {
        getThreads: async () =>
          Object.fromEntries(Object.entries(state).map(([id, resolved]) => [id, { messages: [], resolved }])),
        setThreadResolved: async (docId: string, threadId: string, resolved: boolean) => {
          if (threadId === failOn) throw new Error("500 boom");
          sent.push({ docId, threadId, resolved });
          state[threadId] = resolved;
        },
      };
      return { session, fake, sent, failOn: (id: string) => void (failOn = id) };
    }

    it("resolves open threads by id and returns them resolved", async () => {
      const { session, fake, sent } = withThreads({ t1: false, t2: false });
      const done = await session.resolveComments("main.tex", ["t1", "t1"]);
      expect(sent).toEqual([{ docId: DOC_ID, threadId: "t1", resolved: true }]);
      expect(done.map((c) => [c.threadId, c.text, c.resolved])).toEqual([["t1", "hello", true]]);
      expect(fake.applies).toBe(0); // no op on the document
    });

    it("reopens resolved threads", async () => {
      const { session, sent } = withThreads({ t1: true, t2: false });
      const done = await session.reopenComments("main.tex", ["t1"]);
      expect(sent).toEqual([{ docId: DOC_ID, threadId: "t1", resolved: false }]);
      expect(done[0].resolved).toBe(false);
    });

    it("leaves threads already in the wanted state alone", async () => {
      const { session, sent } = withThreads({ t1: true, t2: false });
      const done = await session.resolveComments("main.tex", ["t1", "t2"]);
      expect(sent.map((s) => s.threadId)).toEqual(["t2"]);
      expect(done.map((c) => c.resolved)).toEqual([true, true]);
    });

    it("changes nothing if any id is not a comment in the document", async () => {
      const { session, sent } = withThreads({ t1: false, t2: false });
      await expect(session.resolveComments("main.tex", ["t1", "elsewhere"])).rejects.toThrow(
        /not resolved: .*elsewhere.*nothing was resolved/,
      );
      expect(sent).toEqual([]);
    });

    it("names the threads already resolved when a later one fails", async () => {
      const { session, sent, failOn } = withThreads({ t1: false, t2: false });
      failOn("t2");
      await expect(session.resolveComments("main.tex", ["t1", "t2"])).rejects.toThrow(
        /resolved t1 before failing; thread t2 was not resolved: 500 boom/,
      );
      expect(sent.map((s) => s.threadId)).toEqual(["t1"]);
    });

    it("is a no-op for an empty id list", async () => {
      const { session, sent } = withThreads({ t1: false });
      expect(await session.resolveComments("main.tex", [])).toEqual([]);
      expect(sent).toEqual([]);
    });
  });
});

describe("reliability paths", () => {
  it("not-transmitted retries then succeeds once", async () => {
    const { session, fake } = makeSession("base");
    fake.failNext = 1;
    await session.append("main.tex", "X");
    expect(fake.text).toBe("base\nX");
    expect(fake.applies).toBe(1); // applied exactly once
  });
  it("unconfirmed edit raises conflict and does not duplicate", async () => {
    const { session, fake } = makeSession("base", 0, 0.4);
    fake.confirm = false;
    await expect(session.append("main.tex", "X")).rejects.toBeInstanceOf(EditConflictError);
    expect(fake.applies).toBe(1); // applied at most once; client did NOT retry
  });
});

describe("input validation", () => {
  it("insert with negative line/col throws EditError", async () => {
    const { session } = makeSession("abc");
    await expect(session.insert("main.tex", -1, 0, "x")).rejects.toBeInstanceOf(EditError);
  });
  it("search with empty query throws", async () => {
    const { session } = makeSession("abc");
    await expect(session.search("main.tex", "")).rejects.toBeInstanceOf(EditError);
  });
  it("editing a binary file throws", async () => {
    const { session } = makeSession("abc");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).entities.push({ id: "f1", name: "img.png", path: "img.png", type: "file", folderId: "root" });
    await expect(session.append("img.png", "x")).rejects.toBeInstanceOf(EditError);
  });
});

describe("account project resolution", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const resolve = (c: OverleafClient, p: string) => (c as any).resolveProject(p) as Promise<[string, string | undefined]>;

  // Seed the project list AND stub listProjects so resolution never hits the network.
  function clientWith(list: { id: string; name: string }[]): OverleafClient {
    const client = new OverleafClient(new Config());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (client as any).projectList = list;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (client as any).listProjects = async () => (client as any).projectList;
    return client;
  }

  it("by id", async () => {
    const id = "a".repeat(24);
    expect(await resolve(new OverleafClient(new Config()), id)).toEqual([id, undefined]);
  });
  it("by name (case-insensitive)", async () => {
    const client = clientWith([
      { id: "a".repeat(24), name: "My Paper" },
      { id: "b".repeat(24), name: "Other" },
    ]);
    expect(await resolve(client, "My Paper")).toEqual(["a".repeat(24), "My Paper"]);
    expect(await resolve(client, "other")).toEqual(["b".repeat(24), "Other"]);
  });
  it("unknown throws", async () => {
    const client = clientWith([{ id: "a".repeat(24), name: "My Paper" }]);
    await expect(resolve(client, "Nope")).rejects.toBeInstanceOf(ProjectNotFoundError);
  });
  it("ambiguous throws", async () => {
    const client = clientWith([
      { id: "a".repeat(24), name: "Dup" },
      { id: "b".repeat(24), name: "Dup" },
    ]);
    await expect(resolve(client, "Dup")).rejects.toBeInstanceOf(ProjectNotFoundError);
  });
});

describe("uploadFile", () => {
  const PNG = Buffer.from("iVBORw0KGgo=", "base64");

  function withFakeRest(session: ProjectSession) {
    const calls: { name: string; folderId: string; size: number; mime: string }[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).rest = {
      uploadFile: async (name: string, folderId: string, data: Uint8Array, mime: string) => {
        calls.push({ name, folderId, size: data.byteLength, mime });
        return { _id: "file1" };
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).rootFolderId = "root";
    return calls;
  }

  it("uploads bytes, registers the file and replaces a same-named one", async () => {
    const { session } = makeSession("x");
    const calls = withFakeRest(session);
    const res = await session.uploadFile(PNG, undefined, "plot.png");
    expect(res.path).toBe("plot.png");
    expect(calls).toEqual([{ name: "plot.png", folderId: "root", size: PNG.length, mime: "image/png" }]);
    await session.uploadFile(PNG, undefined, "plot.png");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const files = (session as any).entities.filter((e: { type: string }) => e.type === "file");
    expect(files).toHaveLength(1);
  });

  it("reads a local file and uses its basename", async () => {
    const { session } = makeSession("x");
    const calls = withFakeRest(session);
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const file = join(mkdtempSync(join(tmpdir(), "cl-")), "wandb_loss.png");
    writeFileSync(file, PNG);
    const res = await session.uploadFile(file);
    expect(res.path).toBe("wandb_loss.png");
    expect(calls[0].mime).toBe("image/png");
  });

  it("refuses to relabel a non-image local file via `name`", async () => {
    const { session } = makeSession("x");
    const calls = withFakeRest(session);
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const file = join(mkdtempSync(join(tmpdir(), "cl-")), "id_rsa");
    writeFileSync(file, "-----BEGIN OPENSSH PRIVATE KEY-----\n");
    await expect(session.uploadFile(file, undefined, "figure.png")).rejects.toThrow(/unsupported/);
    expect(calls).toHaveLength(0);
  });

  it("rejects unsupported types, empty data, missing names and bad names", async () => {
    const { session } = makeSession("x");
    withFakeRest(session);
    await expect(session.uploadFile(PNG, undefined, "a.exe")).rejects.toThrow(/unsupported/);
    await expect(session.uploadFile(Buffer.alloc(0), undefined, "a.png")).rejects.toThrow(/empty/);
    await expect(session.uploadFile(PNG)).rejects.toThrow(/name is required/);
    await expect(session.uploadFile(PNG, undefined, "../a.png")).rejects.toThrow(/invalid file name/);
  });
});

describe("tracked changes: listing and the overwrite guard", () => {
  // "hello brave world" with Kenny's pending insertion "brave " at [6, 12).
  function withSuggestion() {
    const m = makeSession("hello brave world");
    m.fake.ranges = {
      changes: [{ id: "c1", op: { p: 6, i: "brave " }, metadata: { user_id: "u-kenny", ts: "2026-11-08T09:00:00.000Z" } }],
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (m.session as any).project = {
      owner: { _id: "u-owner", first_name: "Ada", email: "ada@example.org" },
      members: [{ _id: "u-kenny", first_name: "Kenny", last_name: "S", email: "kenny@example.org" }],
    };
    return m;
  }

  it("listTrackedChanges decodes changes and names the author", async () => {
    const { session } = withSuggestion();
    expect(await session.listTrackedChanges("main.tex")).toEqual([
      {
        id: "c1",
        path: "main.tex",
        kind: "insert",
        text: "brave ",
        offset: 6,
        line: 0,
        column: 6,
        userId: "u-kenny",
        author: "Kenny S",
        email: "kenny@example.org",
        timestamp: "2026-11-08T09:00:00.000Z",
      },
    ]);
  });

  it("listTrackedChanges is empty when the doc has no ranges", async () => {
    const { session } = makeSession("plain");
    expect(await session.listTrackedChanges("main.tex")).toEqual([]);
  });

  it("refuses an edit that touches a suggestion and sends nothing", async () => {
    const { session, fake } = withSuggestion();
    const err = await session.replaceText("main.tex", "brave", "bold").catch((e) => e);
    expect(err).toBeInstanceOf(TrackedChangeConflictError);
    expect(err.message).toMatch(/insertion by Kenny S at 0:6/);
    expect(err.changes.map((c: { id: string }) => c.id)).toEqual(["c1"]);
    expect(fake.applies).toBe(0);
    expect(fake.text).toBe("hello brave world");
  });

  it("refuses for tracked edits too (a suggestion on a suggestion)", async () => {
    const { session, fake } = withSuggestion();
    await expect(session.insertAt("main.tex", 8, "x", { trackChanges: true })).rejects.toBeInstanceOf(TrackedChangeConflictError);
    expect(fake.applies).toBe(0);
  });

  it("lets edits elsewhere through", async () => {
    const { session, fake } = withSuggestion();
    await session.replaceText("main.tex", "world", "there");
    expect(fake.text).toBe("hello brave there");
  });

  it("reads fresh ranges: a suggestion made after the doc was opened still blocks", async () => {
    const { session, fake } = makeSession("hello brave world");
    await session.readDocument("main.tex"); // opened while there were no suggestions
    fake.ranges = { changes: [{ id: "late", op: { p: 6, i: "brave " } }] };
    await expect(session.deleteRange("main.tex", 6, 11)).rejects.toBeInstanceOf(TrackedChangeConflictError);
  });

  it("overwriteTrackedChanges skips the check", async () => {
    const { session, fake } = withSuggestion();
    await session.replaceText("main.tex", "brave", "bold", 0, { overwriteTrackedChanges: true });
    expect(fake.text).toBe("hello bold world");
  });

  describe("own suggestions vs a co-author's", () => {
    // "hello brave new world": the signed-in user's insertion "brave " at [6, 12) and Kenny's
    // insertion "new " at [12, 16).
    function withMine(selfId: string | null = "u-owner") {
      const m = makeSession("hello brave new world");
      m.fake.ranges = {
        changes: [
          { id: "own", op: { p: 6, i: "brave " }, metadata: { user_id: "u-owner" } },
          { id: "theirs", op: { p: 12, i: "new " }, metadata: { user_id: "u-kenny" } },
        ],
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const s = m.session as any;
      s.project = {
        owner: { _id: "u-owner", first_name: "Ada" },
        members: [{ _id: "u-kenny", first_name: "Kenny", last_name: "S" }],
      };
      s.rest = { currentUserId: async () => selfId };
      return m;
    }

    it("allows an edit that touches only one's own suggestion", async () => {
      const { session, fake } = withMine();
      await session.insertAt("main.tex", 8, "x", { trackChanges: true });
      expect(fake.text).toBe("hello brxave new world");
      await session.replaceText("main.tex", "brxave", "bold");
      expect(fake.text).toBe("hello bold new world");
    });

    it("refuses an edit that touches a co-author's suggestion", async () => {
      const { session, fake } = withMine();
      const err = await session.insertAt("main.tex", 14, "x", { trackChanges: true }).catch((e) => e);
      expect(err).toBeInstanceOf(TrackedChangeConflictError);
      expect(err.message).toMatch(/insertion by Kenny S/);
      expect(fake.applies).toBe(0);
    });

    it("refuses a mixed edit and names only the co-author's suggestion", async () => {
      const { session, fake } = withMine();
      const err = await session.deleteRange("main.tex", 8, 14).catch((e) => e);
      expect(err).toBeInstanceOf(TrackedChangeConflictError);
      expect(err.changes.map((c: { id: string }) => c.id)).toEqual(["theirs"]);
      expect(err.message).not.toMatch(/Ada/);
      expect(fake.applies).toBe(0);
    });

    it("protects every suggestion when the signed-in user is unknown", async () => {
      const { session, fake } = withMine(null);
      await expect(session.insertAt("main.tex", 8, "x")).rejects.toBeInstanceOf(TrackedChangeConflictError);
      expect(fake.applies).toBe(0);
    });

    it("overwriteTrackedChanges lets a co-author edit through", async () => {
      const { session, fake } = withMine();
      await session.deleteRange("main.tex", 8, 14, { overwriteTrackedChanges: true });
      expect(fake.text).toBe("hello brw world");
    });
  });

  describe("accepting", () => {
    function withAccept() {
      const m = withSuggestion();
      const sent: { docId: string; ids: string[] }[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (m.session as any).rest = {
        currentUserId: async () => "u-owner",
        acceptChanges: async (docId: string, ids: string[]) => void sent.push({ docId, ids }),
      };
      return { ...m, sent };
    }

    it("accepts pending changes by id and returns them", async () => {
      const { session, fake, sent } = withAccept();
      const accepted = await session.acceptTrackedChanges("main.tex", ["c1", "c1"]);
      expect(sent).toEqual([{ docId: DOC_ID, ids: ["c1"] }]);
      expect(accepted.map((c) => [c.id, c.author])).toEqual([["c1", "Kenny S"]]);
      expect(fake.text).toBe("hello brave world"); // text unchanged
      expect(fake.applies).toBe(0);
    });

    it("accepts nothing if any id is not pending", async () => {
      const { session, sent } = withAccept();
      await expect(session.acceptTrackedChanges("main.tex", ["c1", "gone"])).rejects.toThrow(/not pending.*gone/);
      expect(sent).toEqual([]);
    });

    it("is a no-op for an empty id list", async () => {
      const { session, sent } = withAccept();
      expect(await session.acceptTrackedChanges("main.tex", [])).toEqual([]);
      expect(sent).toEqual([]);
    });

    it("lists the whole project's changes when no path is given", async () => {
      const { session } = withAccept();
      expect((await session.listTrackedChanges()).map((c) => [c.path, c.id])).toEqual([["main.tex", "c1"]]);
    });
  });

  it("does not block comments on suggested text", async () => {
    const { session, fake } = withSuggestion();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).rest = { postThreadMessage: async () => ({}) };
    const c = await session.addComment("main.tex", 6, 11, "nice");
    expect(c.text).toBe("brave");
    expect(fake.applies).toBe(1);
  });
});

describe("compile", () => {
  function withRest(statuses: string[]) {
    const { session } = makeSession("x");
    session.compileRetryDelayMs = 0;
    const calls: number[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (session as any).rest = {
      compile: async () => {
        calls.push(1);
        return { status: statuses[Math.min(calls.length, statuses.length) - 1], outputFiles: [] };
      },
    };
    return { session, calls };
  }

  it("retries a too-recently-compiled response instead of reporting it as a clean build", async () => {
    const { session, calls } = withRest(["too-recently-compiled", "too-recently-compiled", "success"]);
    const r = await session.compile();
    expect(r.status).toBe("success");
    expect(calls.length).toBe(3);
  });

  it("throws if Overleaf keeps rate-limiting", async () => {
    const { session } = withRest(["too-recently-compiled"]);
    await expect(session.compile()).rejects.toThrow(/rate-limited/);
  });
});

describe("optimistic concurrency (expectedVersion)", () => {
  it("applies the edit when the document is still at the expected version", async () => {
    const { session, fake } = makeSession("hello", 5);
    const doc = await session.append("main.tex", "x", { expectedVersion: 5 });
    expect(doc.version).toBe(6);
    expect(fake.text).toBe("hello\nx");
  });

  it("refuses a stale edit without sending anything", async () => {
    const { session, fake } = makeSession("hello", 5);
    await expect(session.append("main.tex", "x", { expectedVersion: 4 })).rejects.toBeInstanceOf(EditConflictError);
    expect(fake.applies).toBe(0);
    expect(fake.text).toBe("hello");
  });

  it("names the current and expected versions in the error", async () => {
    const { session } = makeSession("hello", 5);
    await expect(session.setText("main.tex", "new", { expectedVersion: 2 })).rejects.toThrow(/version 5.*expected 2/);
  });

  it("lets edits chain on the version each one returns, and rejects a stale one afterwards", async () => {
    const { session, fake } = makeSession("a", 0);
    // The returned Document is the live mirror (mutated by later edits), so capture the number.
    const v1 = (await session.insertAt("main.tex", 1, "b", { expectedVersion: 0 })).version;
    const v2 = (await session.insertAt("main.tex", 2, "c", { expectedVersion: v1 })).version;
    expect([v1, v2]).toEqual([1, 2]);
    await expect(session.insertAt("main.tex", 0, "z", { expectedVersion: v1 })).rejects.toBeInstanceOf(EditConflictError);
    expect(fake.text).toBe("abc");
  });

  it("checks every write operation", async () => {
    const { session } = makeSession("abc\ndef", 3);
    const opts = { expectedVersion: 0 };
    await expect(session.insert("main.tex", 0, 0, "x", opts)).rejects.toBeInstanceOf(EditConflictError);
    await expect(session.deleteRange("main.tex", 0, 1, opts)).rejects.toBeInstanceOf(EditConflictError);
    await expect(session.replaceRange("main.tex", 0, 1, "x", opts)).rejects.toBeInstanceOf(EditConflictError);
    await expect(session.replaceText("main.tex", "a", "b", 0, opts)).rejects.toBeInstanceOf(EditConflictError);
    await expect(session.deleteLines("main.tex", 0, 0, opts)).rejects.toBeInstanceOf(EditConflictError);
  });

  it("edits unconditionally when expectedVersion is omitted", async () => {
    const { session } = makeSession("hello", 9);
    await session.append("main.tex", "x");
    expect(await session.readDocument("main.tex")).toBe("hello\nx");
  });
});

describe("folders: move and delete", () => {
  const folder = (id: string, name: string, folders: unknown[] = []) => ({ _id: id, name, docs: [], fileRefs: [], folders });

  /** root: main.tex, a/{x.tex, img.png (file), b/y.tex}, c/ (empty) */
  function makeTree() {
    const { session } = makeSession("x");
    const calls: [string, ...unknown[]][] = [];
    const s = session as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    s.project = {
      rootFolder: [folder("root", "rootFolder", [folder("fa", "a", [folder("fb", "b")]), folder("fc", "c")])],
    };
    s.rootFolderId = "root";
    s.entities = [
      { id: "d0", name: "main.tex", path: "main.tex", type: "doc", folderId: "root" },
      { id: "d1", name: "x.tex", path: "a/x.tex", type: "doc", folderId: "fa" },
      { id: "f1", name: "img.png", path: "a/img.png", type: "file", folderId: "fa" },
      { id: "d2", name: "y.tex", path: "a/b/y.tex", type: "doc", folderId: "fb" },
    ];
    s.rest = {
      moveEntity: async (...a: unknown[]) => void calls.push(["move", ...a]),
      deleteEntity: async (...a: unknown[]) => void calls.push(["delete", ...a]),
    };
    const paths = () => s.entities.map((e: { path: string }) => e.path).sort();
    return { session, calls, paths, event: (n: string, a: unknown[]) => s.onEvent(n, a) };
  }

  it("registers a new document once, whether the realtime event or the REST reply comes first", async () => {
    const { session, event } = makeTree();
    (session as any).rest.createDoc = async () => ({ _id: "dn" }); // eslint-disable-line @typescript-eslint/no-explicit-any
    event("reciveNewDoc", ["root", { _id: "dn", name: "new.tex" }]); // event first
    await session.createDocument("new.tex");
    event("reciveNewDoc", ["root", { _id: "dn", name: "new.tex" }]); // and a repeat
    expect(session.listDocuments().filter((d) => d.path === "new.tex")).toHaveLength(1);
  });

  it("lists folders with their full paths", () => {
    expect(makeTree().session.listFolders().map((f) => f.path)).toEqual(["a", "a/b", "c"]);
  });

  it("moves a document into a folder and back to the root", async () => {
    const { session, calls, paths } = makeTree();
    await session.moveEntity("main.tex", "c");
    expect(calls).toEqual([["move", "d0", "doc", "fc"]]);
    expect(paths()).toContain("c/main.tex");
    await session.moveEntity("c/main.tex", "/");
    expect(calls[1]).toEqual(["move", "d0", "doc", "root"]);
    expect(paths()).toContain("main.tex");
  });

  it("moves a folder and re-paths everything inside it", async () => {
    const { session, calls, paths } = makeTree();
    await session.moveEntity("a", "c");
    expect(calls).toEqual([["move", "fa", "folder", "fc"]]);
    expect(paths()).toEqual(["c/a/b/y.tex", "c/a/img.png", "c/a/x.tex", "main.tex"]);
    expect(session.listFolders().map((f) => f.path)).toEqual(["c", "c/a", "c/a/b"]);
  });

  it("moving to where it already is is a no-op", async () => {
    const { session, calls } = makeTree();
    await session.moveEntity("a/x.tex", "a");
    await session.moveEntity("a/b", "a");
    expect(calls).toEqual([]);
  });

  it("refuses to move a folder into itself or a subfolder", async () => {
    const { session, calls } = makeTree();
    await expect(session.moveEntity("a", "a")).rejects.toBeInstanceOf(EditError);
    await expect(session.moveEntity("a", "a/b")).rejects.toThrow(/into itself/);
    expect(calls).toEqual([]);
  });

  it("refuses a move that would collide with an existing name", async () => {
    const { session, calls } = makeTree();
    (session as any).entities.push({ id: "d9", name: "x.tex", path: "x.tex", type: "doc", folderId: "root" }); // eslint-disable-line @typescript-eslint/no-explicit-any
    await expect(session.moveEntity("a/x.tex", "/")).rejects.toThrow(/already exists/);
    expect(calls).toEqual([]);
  });

  it("rejects unknown items and destinations", async () => {
    const { session } = makeTree();
    await expect(session.moveEntity("nope.tex", "c")).rejects.toBeInstanceOf(DocumentNotFoundError);
    await expect(session.moveEntity("main.tex", "nope")).rejects.toBeInstanceOf(DocumentNotFoundError);
  });

  it("refuses to delete a non-empty folder unless recursive, reporting what is inside", async () => {
    const { session, calls } = makeTree();
    await expect(session.deleteFolder("a")).rejects.toThrow(/2 documents, 1 files, 1 subfolders/);
    expect(calls).toEqual([]);
  });

  it("deletes a folder recursively, dropping its whole subtree locally", async () => {
    const { session, calls, paths } = makeTree();
    const r = await session.deleteFolder("a", true);
    expect(r).toEqual({ deleted: "a", documents: 2, files: 1, folders: 1 });
    expect(calls).toEqual([["delete", "fa", "folder"]]);
    expect(paths()).toEqual(["main.tex"]);
    expect(session.listFolders().map((f) => f.path)).toEqual(["c"]);
  });

  it("deletes an empty folder without recursive", async () => {
    const { session, calls } = makeTree();
    await session.deleteFolder("c");
    expect(calls).toEqual([["delete", "fc", "folder"]]);
  });

  it("keeps local state right when the realtime events repeat or come from a collaborator", async () => {
    const { session, paths, event } = makeTree();
    await session.moveEntity("a", "c");
    event("reciveEntityMove", ["fa", "fc"]); // echo of our own move: must not change anything
    expect(session.listFolders().map((f) => f.path)).toEqual(["c", "c/a", "c/a/b"]);
    event("reciveEntityMove", ["d2", "root"]); // a collaborator moves a doc out
    expect(paths()).toContain("y.tex");
    event("removeEntity", ["fc", "editor"]); // a collaborator deletes c (one event for the subtree)
    expect(paths()).toEqual(["main.tex", "y.tex"]);
    expect(session.listFolders()).toEqual([]);
    event("reciveEntityRename", ["d0", "paper.tex"]);
    expect(paths()).toContain("paper.tex");
  });
});

describe("compile settings", () => {
  function setup() {
    const { session } = makeSession("x");
    const s = session as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    s.project = { compiler: "pdflatex", rootDoc_id: "d0", imageName: "texlive-full:2026.1", rootFolder: [] };
    s.entities = [
      { id: "d0", name: "main.tex", path: "main.tex", type: "doc", folderId: "root" },
      { id: "d1", name: "thesis.tex", path: "chapters/thesis.tex", type: "doc", folderId: "fc" },
      { id: "f1", name: "logo.png", path: "logo.png", type: "file", folderId: "root" },
    ];
    const sent: unknown[] = [];
    s.rest = { updateSettings: async (x: unknown) => void sent.push(x) };
    return { session, sent, event: (n: string, a: unknown[]) => s.onEvent(n, a) };
  }

  it("reports the main file path, compiler and image in project info", () => {
    const info = setup().session.projectInfo();
    expect([info.compiler, info.rootDoc, info.imageName]).toEqual(["pdflatex", "main.tex", "texlive-full:2026.1"]);
  });

  it("changes the compiler and the main document in one call", async () => {
    const { session, sent } = setup();
    const info = await session.setCompileSettings({ compiler: "xelatex", rootDoc: "chapters/thesis.tex" });
    expect(sent).toEqual([{ compiler: "xelatex", rootDocId: "d1" }]);
    expect([info.compiler, info.rootDoc]).toEqual(["xelatex", "chapters/thesis.tex"]);
  });

  it("rejects bad input before calling Overleaf", async () => {
    const { session, sent } = setup();
    await expect(session.setCompileSettings({ compiler: "word" })).rejects.toThrow(/unknown compiler/);
    await expect(session.setCompileSettings({ rootDoc: "logo.png" })).rejects.toThrow(/not a document/);
    await expect(session.setCompileSettings({ rootDoc: "missing.tex" })).rejects.toBeInstanceOf(DocumentNotFoundError);
    await expect(session.setCompileSettings({ imageName: "  " })).rejects.toThrow(/must not be empty/);
    await expect(session.setCompileSettings({})).rejects.toThrow(/nothing to change/);
    expect(sent).toEqual([]);
  });

  it("follows settings changed by a collaborator", () => {
    const { session, event } = setup();
    event("compilerUpdated", ["lualatex"]);
    event("rootDocUpdated", ["d1"]);
    event("imageNameUpdated", ["texlive-full:2025.1"]);
    const info = session.projectInfo();
    expect([info.compiler, info.rootDoc, info.imageName]).toEqual(["lualatex", "chapters/thesis.tex", "texlive-full:2025.1"]);
  });
});

describe("upload and download", () => {
  function setup() {
    const { session } = makeSession("doc text");
    const s = session as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    s.project = {
      rootFolder: [{ _id: "root", name: "rootFolder", docs: [], fileRefs: [], folders: [{ _id: "fi", name: "img", docs: [], fileRefs: [], folders: [] }] }],
    };
    s.rootFolderId = "root";
    s.entities = [
      { id: DOC_ID, name: "main.tex", path: "main.tex", type: "doc", folderId: "root" },
      { id: "f1", name: "logo.png", path: "logo.png", type: "file", folderId: "root" },
    ];
    const uploads: unknown[][] = [];
    let next: Record<string, unknown> = { success: true, entity_id: "new1", entity_type: "file" };
    s.rest = {
      upload: async (...a: unknown[]) => (uploads.push(a), next),
      fetchBuffer: async (p: string) => Buffer.from(`bytes of ${p}`),
    };
    return { session, uploads, reply: (r: Record<string, unknown>) => (next = r), entities: () => s.entities as { id: string; path: string; type: string }[] };
  }

  it("uploads into a folder and registers the new entry once", async () => {
    const { session, uploads, entities } = setup();
    const r = await session.uploadFile("fig.png", new Uint8Array([1, 2]), "img");
    expect(r).toEqual({ id: "new1", type: "file", path: "img/fig.png", replaced: false });
    expect(uploads[0].slice(0, 2)).toEqual(["fi", "fig.png"]);
    expect(uploads[0][3]).toBe("image/png");
    expect(entities().filter((e) => e.path === "img/fig.png")).toHaveLength(1);
  });

  it("refuses to replace an existing file unless overwrite is set", async () => {
    const { session, uploads } = setup();
    await expect(session.uploadFile("logo.png", new Uint8Array([1]))).rejects.toThrow(/overwrite=true/);
    expect(uploads).toEqual([]);
  });

  it("replaces on overwrite, dropping the old entry (and the stale doc mirror)", async () => {
    const { session, reply, entities } = setup();
    reply({ success: true, entity_id: "newer", entity_type: "file" });
    const r = await session.uploadFile("logo.png", new Uint8Array([9]), undefined, true);
    expect(r.replaced).toBe(true);
    expect(entities().map((e) => e.id).sort()).toEqual(["doc1", "newer"]);
  });

  it("keeps a re-uploaded document's id and forgets its cached text", async () => {
    const { session, reply, entities } = setup();
    expect(await session.readDocument("main.tex")).toBe("doc text"); // opens the mirror
    reply({ success: true, entity_id: DOC_ID, entity_type: "doc" });
    await session.uploadFile("main.tex", Buffer.from("fresh"), undefined, true);
    expect(entities().filter((e) => e.path === "main.tex")).toHaveLength(1);
    expect(((session as any).docs as Map<string, unknown>).has(DOC_ID)).toBe(false); // eslint-disable-line @typescript-eslint/no-explicit-any
  });

  it("validates the name and destination, and reports a rejected upload", async () => {
    const { session, reply } = setup();
    await expect(session.uploadFile("a/b.png", new Uint8Array())).rejects.toThrow(/plain file name/);
    await expect(session.uploadFile("img", new Uint8Array())).rejects.toThrow(/is a folder/);
    await expect(session.uploadFile("x.png", new Uint8Array(), "nope")).rejects.toBeInstanceOf(DocumentNotFoundError);
    reply({ success: false, error: "too big" });
    await expect(session.uploadFile("y.png", new Uint8Array())).rejects.toThrow(/rejected the upload/);
  });

  it("downloads a document as its text and a binary file through the file endpoint", async () => {
    const { session } = setup();
    const doc = await session.downloadFile("main.tex");
    expect([doc.type, doc.data.toString()]).toEqual(["doc", "doc text"]);
    const file = await session.downloadFile("logo.png");
    expect([file.type, file.data.toString()]).toEqual(["file", `bytes of /project/${"p".repeat(24)}/file/f1`]);
    expect((await session.downloadProjectZip()).toString()).toBe(`bytes of /project/${"p".repeat(24)}/download/zip`);
    await expect(session.downloadFile("missing.png")).rejects.toBeInstanceOf(DocumentNotFoundError);
  });
});

describe("project search", () => {
  const DOCS: Record<string, string> = {
    "main.tex": "\\section{Intro}\nWe study cats.\nCats are great.\n",
    "chapters/a.tex": "Dogs and cats.\nNothing here.\n",
    "refs.bib": "@article{cat1, title={Cats}}\n",
    "z.tex": "no match\n",
  };

  function setup(overrides: Record<string, string | Error> = {}) {
    const { session } = makeSession("x");
    const s = session as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    s.entities = [
      ...Object.keys(DOCS).map((p, i) => ({ id: `d${i}`, name: p.split("/").pop(), path: p, type: "doc", folderId: "root" })),
      { id: "img", name: "logo.png", path: "logo.png", type: "file", folderId: "root" },
    ];
    const reads: string[] = [];
    s.readDocument = async (p: string) => {
      reads.push(p);
      const v = overrides[p] ?? DOCS[p];
      if (v instanceof Error) throw v;
      return v;
    };
    return { session, reads };
  }

  it("finds matches across documents in path order, with 0-based positions", async () => {
    const { session, reads } = setup();
    const r = await session.searchProject("cats", { caseSensitive: false });
    expect(r.files.map((f) => f.path)).toEqual(["chapters/a.tex", "main.tex", "refs.bib"]);
    expect(r.totalMatches).toBe(4);
    expect(r.filesSearched).toBe(4);
    expect(r.files[1].matches.map((m) => [m.line, m.column, m.text])).toEqual([
      [1, 9, "We study cats."],
      [2, 0, "Cats are great."],
    ]);
    expect(reads).not.toContain("logo.png"); // binary files are never read
  });

  it("restricts the files with a glob, before reading them", async () => {
    const { session, reads } = setup();
    const r = await session.searchProject("cats", { glob: "*.tex" });
    expect(r.files.map((f) => f.path)).toEqual(["chapters/a.tex", "main.tex"]);
    expect(reads).not.toContain("refs.bib");
  });

  it("adds context lines around a match", async () => {
    const { session } = setup();
    const r = await session.searchProject("study", { context: 1 });
    expect(r.files[0].matches[0]).toMatchObject({ before: ["\\section{Intro}"], after: ["Cats are great."] });
  });

  it("stops at maxMatches and says so", async () => {
    const { session } = setup();
    const r = await session.searchProject("cats", { caseSensitive: false, maxMatches: 2 });
    expect(r.totalMatches).toBe(2);
    expect(r.truncated).toBe(true);
    const all = await session.searchProject("cats", { caseSensitive: false, maxMatches: 4 });
    expect(all.truncated).toBe(false);
  });

  it("supports regexes and rejects a bad one before reading anything", async () => {
    const { session, reads } = setup();
    expect((await session.searchProject("^\\\\section", { regex: true })).files.map((f) => f.path)).toEqual(["main.tex"]);
    reads.length = 0;
    await expect(session.searchProject("(", { regex: true })).rejects.toBeInstanceOf(EditError);
    expect(reads).toEqual([]);
  });

  it("reports unreadable documents instead of failing the whole search", async () => {
    const { session } = setup({ "z.tex": new Error("gone") });
    const r = await session.searchProject("cats", { caseSensitive: false });
    expect(r.errors).toEqual([{ path: "z.tex", error: "gone" }]);
    expect(r.filesSearched).toBe(3);
    expect(r.totalMatches).toBe(4);
  });

  it("single-document search gains regex and case options and the match length", async () => {
    const { session } = makeSession("Foo foo");
    expect((await session.search("main.tex", "foo")).map((h) => h.offset)).toEqual([4]);
    expect((await session.search("main.tex", "foo", { caseSensitive: false })).map((h) => h.offset)).toEqual([0, 4]);
    expect((await session.search("main.tex", "o+", { regex: true }))[0]).toEqual({ offset: 1, line: 0, column: 1, length: 2 });
  });
});

describe("projects and tags (account level)", () => {
  const ID = (c: string) => c.repeat(24);
  const PROJECTS = [
    { id: ID("a"), name: "Thesis", accessLevel: "owner", archived: false, trashed: false },
    { id: ID("b"), name: "Shared paper", accessLevel: "readAndWrite", archived: false, trashed: false },
    { id: ID("c"), name: "Notes", accessLevel: "owner", archived: false, trashed: false },
  ];
  const TAGS = [
    { _id: "t1", name: "Work", color: "#ff0000", project_ids: [ID("a"), ID("b")] },
    { _id: "t2", name: "Ideas", project_ids: [] },
  ];

  function setup() {
    const client = new OverleafClient(new Config());
    const calls: unknown[][] = [];
    const c = client as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    c.listProjects = async () => PROJECTS;
    c.account = new Proxy({}, {
      get: (_t, name: string) => async (...a: unknown[]) => {
        calls.push([name, ...a]);
        if (name === "listTags") return TAGS;
        if (name === "createProject") return { project_id: "new-id" };
        if (name === "cloneProject") return { project_id: "copy-id" };
        if (name === "createTag") return { _id: "t9", name: a[0], color: a[1], project_ids: [] };
        return {};
      },
    });
    return { client, calls, c };
  }

  it("lists tags with counts, and projects with their tag names", async () => {
    const { client } = setup();
    expect((await client.listTags()).map((t) => [t.name, t.projectCount])).toEqual([["Work", 2], ["Ideas", 0]]);
    const all = await client.listProjectsWithTags();
    expect(all.map((p) => [p.name, p.tags])).toEqual([["Thesis", ["Work"]], ["Shared paper", ["Work"]], ["Notes", []]]);
  });

  it("filters projects by tag name (case-insensitive) or id, and lists the tags when it is unknown", async () => {
    const { client } = setup();
    expect((await client.listProjectsWithTags("work")).map((p) => p.name)).toEqual(["Thesis", "Shared paper"]);
    expect((await client.listProjectsWithTags("t2")).map((p) => p.name)).toEqual([]);
    await expect(client.listProjectsWithTags("nope")).rejects.toThrow(/available: Work, Ideas/);
  });

  it("validates tag names and colours before calling Overleaf", async () => {
    const { client, calls } = setup();
    await expect(client.createTag("  ")).rejects.toThrow(/must not be empty/);
    await expect(client.createTag("x", "red")).rejects.toThrow(/hex value/);
    expect(calls).toEqual([]);
    expect((await client.createTag("New", "#00ff00")).id).toBe("t9");
  });

  it("tags and untags a project by name", async () => {
    const { client, calls } = setup();
    await client.tagProject("Notes", "ideas");
    await client.tagProject("Notes", "Ideas", true);
    expect(calls.filter((c) => /tagProject/i.test(String(c[0])))).toEqual([
      ["tagProject", "t2", ID("c")],
      ["untagProject", "t2", ID("c")],
    ]);
  });

  it("copies a project filing the copy under tag ids, and invalidates the project cache", async () => {
    const { client, calls, c } = setup();
    c.projectList = PROJECTS;
    expect(await client.copyProject("Thesis", "Thesis v2", ["work"])).toEqual({ id: "copy-id", name: "Thesis v2" });
    expect(calls.find((x) => x[0] === "cloneProject")).toEqual(["cloneProject", ID("a"), "Thesis v2", ["t1"]]);
    expect(c.projectList).toBeNull();
  });

  it("archives and trashes (and reverses), each time dropping the cached project list", async () => {
    const { client, calls, c } = setup();
    for (const run of [
      () => client.setArchived("Notes"),
      () => client.setArchived("Notes", false),
      () => client.setTrashed("Notes"),
      () => client.setTrashed("Notes", false),
    ]) {
      c.projectList = PROJECTS;
      await run();
      expect(c.projectList).toBeNull();
    }
    expect(calls.map((x) => x[0])).toEqual(["archiveProject", "unarchiveProject", "trashProject", "untrashProject"]);
  });

  it("refuses to delete without the exact name, or a project you do not own", async () => {
    const { client, calls } = setup();
    await expect(client.deleteProject("Thesis", "thesis")).rejects.toThrow(/exactly the project's name/);
    await expect(client.deleteProject("Shared paper", "Shared paper")).rejects.toThrow(/only the owner/);
    expect(calls).toEqual([]);
  });

  it("deletes with the exact name, closing its open session", async () => {
    const { client, calls, c } = setup();
    let closed = false;
    c.projects.set(ID("a"), { close: () => (closed = true) });
    expect(await client.deleteProject(ID("a"), "Thesis")).toEqual({ id: ID("a"), name: "Thesis" });
    expect(calls).toEqual([["deleteProject", ID("a")]]);
    expect([closed, c.projects.has(ID("a")), c.projectList]).toEqual([true, false, null]);
  });

  it("rejects empty or over-long project names", async () => {
    const { client, calls } = setup();
    await expect(client.createProject(" ")).rejects.toThrow(/must not be empty/);
    await expect(client.renameProject("Notes", "x".repeat(151))).rejects.toThrow(/too long/);
    expect(calls).toEqual([]);
  });
});

describe("history and labels", () => {
  const U = { first_name: "Ada", last_name: "L" };
  const upd = (fromV: number, toV: number, extra: Record<string, unknown> = {}) => ({ fromV, toV, meta: { users: [U], start_ts: 0, end_ts: 0 }, ...extra });
  const ENTRIES = [
    upd(10, 12, { pathnames: ["main.tex"] }),
    upd(8, 10, { pathnames: ["a.tex"] }),
    upd(5, 8, { pathnames: ["main.tex"] }),
    upd(0, 5, { project_ops: [{ add: { pathname: "main.tex" } }] }),
  ];

  function setup(fileTree: { pathname: string }[] = [{ pathname: "main.tex" }]) {
    const { session } = makeSession("current text");
    const s = session as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    const calls: unknown[][] = [];
    let labels: Record<string, unknown>[] = [{ id: "l1", comment: "draft", version: 5 }, { id: "l2", comment: "final", version: 12 }, { id: "l3", comment: "draft", version: 8 }];
    let diff: Record<string, unknown>[] = [{ u: "old text" }];
    s.rest = {
      historyUpdates: async (...a: unknown[]) => (calls.push(["updates", ...a]), ENTRIES),
      historyDiff: async (...a: unknown[]) => (calls.push(["diff", ...a]), diff),
      historyFileTreeDiff: async () => fileTree,
      listLabels: async () => labels,
      createLabel: async (...a: unknown[]) => (calls.push(["createLabel", ...a]), { id: "new", comment: a[0], version: a[1] }),
      deleteLabel: async (...a: unknown[]) => void calls.push(["deleteLabel", ...a]),
      restoreFile: async (...a: unknown[]) => (calls.push(["restoreFile", ...a]), { type: "doc", id: "restored1" }),
      revertProject: async (...a: unknown[]) => (calls.push(["revertProject", ...a]), [{ id: "r", type: "doc", path: "main.tex" }]),
    };
    return { session, calls, setDiff: (d: Record<string, unknown>[]) => (diff = d), setLabels: (l: Record<string, unknown>[]) => (labels = l) };
  }

  it("pages the history client-side and chains pages with nextBefore", async () => {
    const { session } = setup();
    const p1 = await session.history({ limit: 2 });
    expect(p1.updates.map((u) => u.toVersion)).toEqual([12, 10]);
    expect(p1.nextBefore).toBe(8); // the page ends with the 8->10 entry; the next one starts at toV 8
    const last = await session.history({ limit: 10 });
    expect(last.updates).toHaveLength(4);
    expect(last.nextBefore).toBeUndefined();
  });

  it("does not offer a next page that would start at version 0", async () => {
    const { session } = setup();
    expect((await session.history({ limit: 4 })).nextBefore).toBeUndefined();
    expect((await session.history({ limit: 3 })).nextBefore).toBe(5);
  });

  it("filters the history by file, counting additions as touching it", async () => {
    const { session } = setup();
    const r = await session.history({ path: "main.tex" });
    expect(r.updates.map((u) => u.toVersion)).toEqual([12, 8, 5]);
    expect((await session.history({ path: "/a.tex" })).updates.map((u) => u.toVersion)).toEqual([10]);
  });

  it("forwards the paging parameters to Overleaf", async () => {
    const { session, calls } = setup();
    await session.history({ limit: 7, before: 10 });
    expect(calls[0]).toEqual(["updates", 7, 10]);
  });

  it("reads a file at a version, and tells an empty file from a missing one", async () => {
    const { session, setDiff } = setup([{ pathname: "main.tex" }]);
    expect(await session.fileAtVersion("main.tex", 5)).toBe("old text");
    setDiff([]);
    expect(await session.fileAtVersion("main.tex", 5)).toBe(""); // exists, just empty
    await expect(session.fileAtVersion("gone.tex", 5)).rejects.toBeInstanceOf(DocumentNotFoundError);
    setDiff([{ binary: true }]);
    await expect(session.fileAtVersion("main.tex", 5)).rejects.toThrow(/binary/);
  });

  it("summarises a diff", async () => {
    const { session, setDiff } = setup();
    setDiff([{ u: "keep " }, { i: "new" }, { d: "old" }, { u: " end" }]);
    const d = await session.diffFile("main.tex", 5, 8);
    expect([d.identical, d.addedChars, d.removedChars, d.chunks.map((c) => c.type)]).toEqual([
      false, 3, 3, ["unchanged", "added", "removed", "unchanged"],
    ]);
    setDiff([{ u: "same" }]);
    expect((await session.diffFile("main.tex", 5, 5)).identical).toBe(true);
  });

  it("labels the latest version by default and rejects an empty comment", async () => {
    const { session, calls } = setup();
    expect((await session.createLabel("  release  ")).version).toBe(12);
    expect(calls.find((c) => c[0] === "createLabel")).toEqual(["createLabel", "release", 12]);
    await session.createLabel("older", 5);
    expect(calls.filter((c) => c[0] === "createLabel")[1]).toEqual(["createLabel", "older", 5]);
    await expect(session.createLabel("   ")).rejects.toBeInstanceOf(EditError);
  });

  it("lists labels newest first and deletes by id or by a unique comment", async () => {
    const { session, calls } = setup();
    expect((await session.listLabels()).map((l) => l.id)).toEqual(["l2", "l3", "l1"]);
    await session.deleteLabel("l1");
    await session.deleteLabel("final");
    expect(calls.filter((c) => c[0] === "deleteLabel")).toEqual([["deleteLabel", "l1"], ["deleteLabel", "l2"]]);
    await expect(session.deleteLabel("draft")).rejects.toThrow(/2 labels are called/);
    await expect(session.deleteLabel("nope")).rejects.toThrow(/known: final, draft, draft/);
  });

  it("restores a file and reports the path once the tree event has arrived", async () => {
    const { session } = setup();
    const pending = session.restoreFile("/main.tex", 5);
    setTimeout(() => (session as any).onEvent("reciveNewDoc", ["root", { _id: "restored1", name: "main (Restored on 18th Oct).tex" }]), 50); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(await pending).toEqual({ id: "restored1", type: "doc", path: "main (Restored on 18th Oct).tex" });
  });

  it("reverts a document in place to its old text, honouring expectedVersion", async () => {
    const { session } = setup();
    const doc = await session.revertFile("main.tex", 5);
    expect(doc.text).toBe("old text");
    await expect(session.revertFile("main.tex", 5, 999)).rejects.toBeInstanceOf(EditConflictError);
  });

  it("restores a project only after labelling what it replaces", async () => {
    const { session, calls } = setup();
    const r = await session.restoreProject(5);
    expect(calls.map((c) => c[0]).filter((n) => n === "createLabel" || n === "revertProject")).toEqual(["createLabel", "revertProject"]);
    expect(r.safetyLabel.comment).toBe("Before restoring to version 5");
    expect(r.safetyLabel.version).toBe(12);
    expect(r.restored).toHaveLength(1);
  });

  it("does not revert the project if the safety label cannot be created", async () => {
    const { session, calls } = setup();
    (session as any).rest.createLabel = async () => { throw new Error("label failed"); }; // eslint-disable-line @typescript-eslint/no-explicit-any
    await expect(session.restoreProject(5)).rejects.toThrow(/label failed/);
    expect(calls.some((c) => c[0] === "revertProject")).toBe(false);
  });
});
