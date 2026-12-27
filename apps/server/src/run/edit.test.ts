import { createHash } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { blobSha, fileContents } from "../mcp/fake-github.js";
import {
  commitOf,
  editDefinition,
  editedFile,
  editResult,
  editToolName,
  parseFileEdit,
  type FileEdit,
} from "./edit.js";
import { ASK_TOOL } from "./ask.js";
import { REPORT_TOOL } from "./report.js";
import { offeredToolName } from "./tools.js";
import { WAIT_TOOL } from "./wait.js";

const edit = (...edits: [string, string][]): FileEdit => ({
  owner: "me",
  repo: "ops",
  branch: "bot/fix",
  path: "a.yaml",
  message: "fix",
  edits: edits.map(([old_text, new_text]) => ({ old_text, new_text })),
});
const same = (text: string) => text;
const apply = (before: string, ...edits: [string, string][]) =>
  editedFile(fileContents(before).content, edit(...edits), same);
const after = (before: string, ...edits: [string, string][]) => {
  const result = apply(before, ...edits);
  return "error" in result ? result.error : result.after;
};
const diffOf = (before: string, ...edits: [string, string][]) => {
  const result = apply(before, ...edits);
  if ("error" in result) throw new Error(result.error);
  return editResult(edit(...edits), result, null).split("+++ b/a.yaml\n")[1];
};

/** Applies a unified diff, checking every line and count in it. */
function patch(before: string, diff: string): string {
  const lines = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const output: string[] = [];
  let next = 0;
  for (const hunk of diff.split(/^(?=@@ )/m)) {
    const [header, ...body] = hunk.replace(/\n$/, "").split("\n");
    const [oldStart, oldCount, newStart, newCount] =
      /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/
        .exec(header!)!
        .slice(1)
        .map(Number) as [number, number, number, number];
    const start = oldCount === 0 ? oldStart : oldStart - 1;
    output.push(...lines.slice(next, start));
    next = start;
    expect(output.length).toBe(newCount === 0 ? newStart : newStart - 1);
    const [oldFrom, newFrom] = [next, output.length];
    body.forEach((line, i) => {
      if (line.startsWith("\\")) return;
      const text = line.slice(1) + (body[i + 1]?.startsWith("\\") ? "" : "\n");
      if (line[0] !== "+") expect(lines[next++]).toBe(text);
      if (line[0] !== "-") output.push(text);
    });
    expect([next - oldFrom, output.length - newFrom]).toEqual([
      oldCount,
      newCount,
    ]);
  }
  return [...output, ...lines.slice(next)].join("");
}

describe("editToolName", () => {
  it("is valid, unique per server, and never the name of a server's tool", () => {
    const servers = [
      "github",
      "a",
      "a__b",
      "a_b",
      "a_",
      "_a",
      "my server",
      "my.server",
      "x".repeat(54),
      "x".repeat(55),
      "x".repeat(56),
      "edit_file_a",
    ];
    const names = servers.map(editToolName);
    expect(names[0]).toBe("edit_file_github");
    for (const name of names)
      expect(name).toMatch(/^(?!.*__)[A-Za-z0-9_-]{1,64}$/);
    expect(new Set(names).size).toBe(servers.length);
    // Every server that could have a tool with that name puts "__" in it.
    expect(names).not.toContain(offeredToolName("edit_file", "a"));
    expect(names).not.toContain(offeredToolName("edit_file_a", "b"));
  });
});

describe("the built-in tools", () => {
  it("have no patterns in their parameters, as some LLM APIs refuse the whole request for one", () => {
    expect(
      JSON.stringify([
        editDefinition("github"),
        REPORT_TOOL,
        ASK_TOOL,
        WAIT_TOOL,
      ]),
    ).not.toContain('"pattern"');
  });
});

describe("parseFileEdit", () => {
  const valid = edit(["a", "b"]);

  it("takes an edit as it is, without trimming anything", () => {
    const spaced = { ...edit([" a\n", ""]), message: " fix\n" };
    expect(parseFileEdit(spaced)).toEqual({ edit: spaced });
  });

  it.each([
    ["an empty old_text", edit(["", "b"]), /old_text|edits/],
    ["an edit without effect", edit(["a", "a"]), /are the same/],
    ["no edits", edit(), /edits/],
    ["a missing branch", { ...valid, branch: undefined }, /branch/],
    ["an empty message", { ...valid, message: " " }, /message/],
    ["an unknown argument", { ...valid, sha: "x" }, /sha/],
    [
      "a path that leads elsewhere",
      { ...valid, path: "apps/../secrets.yaml" },
      /path/,
    ],
    ["an absolute path", { ...valid, path: "/a.yaml" }, /path/],
    [
      "a repository that leads elsewhere",
      { ...valid, repo: "ops/../other" },
      /repo/,
    ],
    ["a repository that is a directory", { ...valid, repo: ".." }, /repo/],
    ["half a character", edit(["\ud83d", "x"]), /surrogate/],
  ])("refuses %s", (_label, args, message) => {
    expect(parseFileEdit(args as Record<string, unknown>)).toEqual({
      error: expect.stringMatching(message),
    });
  });
});

describe("editedFile", () => {
  it.each([
    ["a leading ---", "---\na: 1\nb: 2\n", "a: 1", "a: 3", "---\na: 3\nb: 2\n"],
    ["no line break at the end", "a: 1\nb: 2", "b: 2", "b: 3", "a: 1\nb: 3"],
    ["CRLF", "a: 1\r\nb: 2\r\n", "a: 1", "a: 3", "a: 3\r\nb: 2\r\n"],
    [
      "a byte order mark, tabs and trailing spaces",
      "\ufeffa:\t1  \n\n\n",
      "1",
      "2",
      "\ufeffa:\t2  \n\n\n",
    ],
    [
      "non-ASCII",
      "host: bücher.例え\nx: 🎉é\n",
      "🎉",
      "👍🏽",
      "host: bücher.例え\nx: 👍🏽é\n",
    ],
    [
      "what replace() treats as special",
      "a: 1\nb: 2\n",
      "1",
      "$& $1 $` $' $$",
      "a: $& $1 $` $' $$\nb: 2\n",
    ],
    ["regular expressions", "a.b\nacb\n", "a.b", "", "\nacb\n"],
  ])(
    "changes nothing else in a file with %s",
    (_label, before, oldText, newText, expected) => {
      expect(apply(before, [oldText, newText])).toMatchObject({
        before,
        after: expected,
        sha: blobSha(before),
      });
    },
  );

  it("makes several edits in order, each in the result of the ones before", () => {
    expect(after("a\nb\nc\n", ["a", "x\ny"], ["y\nb", "z"], ["c", "a"])).toBe(
      "x\nz\na\n",
    );
  });

  it.each<[string, string, [string, string][], RegExp]>([
    [
      "isn't there",
      "a\n",
      [["b", "c"]],
      /^old_text was not found in the file\. It has to match exactly/,
    ],
    [
      "is there twice",
      "a\nb\na\n",
      [["a", "c"]],
      /^old_text occurs 2 times in the file\. Add surrounding lines/,
    ],
    ["is there twice, overlapping", "aaa", [["aa", "c"]], /occurs 2 times/],
    [
      "is there very often",
      "a".repeat(1000),
      [["a", "c"]],
      /occurs more than 20 times/,
    ],
    ["differs in whitespace", "a:  1\n", [["a: 1", "c"]], /not found/],
    [
      "is gone after an earlier edit",
      "a\nb\n",
      [
        ["a", "c"],
        ["a", "d"],
      ],
      /^old_text of edit 2 was not found in the file as the edits before it leave it/,
    ],
    [
      "occurs twice after an earlier edit",
      "a\nb\n",
      [
        ["a", "b"],
        ["b", "d"],
      ],
      /^old_text of edit 2 occurs 2 times/,
    ],
    [
      "has other line breaks",
      "a\r\nb\r\n",
      [["a\nb", "c"]],
      /Lines in this file end in "\\r\\n"/,
    ],
    [
      "is changed back",
      "a\nb\n",
      [
        ["a", "c"],
        ["c", "a"],
      ],
      /cancel each other out/,
    ],
    ["is the whole file", "a\n", [["a\n", ""]], /leave the file empty/],
  ])("refuses an edit whose text %s", (_label, before, edits, message) => {
    expect(apply(before, ...edits)).toEqual({
      error: expect.stringMatching(message),
    });
  });

  const [status, resource] = fileContents("a\n").content as [
    CallToolResult["content"][number],
    CallToolResult["content"][number],
  ];
  const withStatus = (text: string) => [
    { type: "text" as const, text },
    resource,
  ];
  it.each<[string, CallToolResult["content"], RegExp]>([
    ["nothing", [], /there is no file/],
    [
      "a directory",
      [{ type: "text", text: '[{"name":"a.yaml"}]' }],
      /there is no file.*a\.yaml/,
    ],
    [
      "a link to a large file",
      [status, { type: "resource_link", uri: "repo://file", name: "a" }],
      /there is no file/,
    ],
    [
      "a binary file",
      [
        status,
        { type: "resource", resource: { uri: "repo://file", blob: "YQo=" } },
      ],
      /binary/,
    ],
    ["several files", [status, resource, resource], /more than one part/],
    [
      "more text",
      [status, { type: "text", text: "a" }, resource],
      /more than one part/,
    ],
    ["a file without its status", [resource], /more than one part/],
    ["no SHA", withStatus("successfully downloaded text file"), /SHA/],
    [
      "another branch than the given one",
      withStatus(
        `successfully downloaded text file (SHA: ${blobSha("a\n")}) Note: the provided ref 'refs/heads/main' does not exist, default branch 'refs/heads/master' was used instead.`,
      ),
      /default branch/,
    ],
    [
      "a file that was cut off",
      fileContents("a", blobSha("a\nb\n")).content,
      /doesn't match its SHA/,
    ],
    [
      "a file that wasn't UTF-8",
      fileContents("a\ufffd", blobSha("a\u00e4")).content,
      /doesn't match its SHA/,
    ],
  ])("refuses %s as the answer", (_label, content, message) => {
    expect(editedFile(content, edit(["a", "b"]), same)).toEqual({
      error: expect.stringMatching(message),
    });
  });

  it("knows the SHA-256 hashes of newer repositories", () => {
    const sha = createHash("sha256").update("blob 2\0a\n").digest("hex");
    expect(
      editedFile(fileContents("a\n", sha).content, edit(["a", "b"]), same),
    ).toMatchObject({ after: "b\n", sha });
  });

  it("refuses a file with a credential, before or after the edit, without saying anything about it", () => {
    const clean = (text: string) => text.replaceAll("hunter2", "[redacted]");
    const errors = [
      editedFile(
        fileContents("a: hunter2\n").content,
        edit(["hunt", "x"]),
        clean,
      ),
      editedFile(
        fileContents("a: hunter2\n").content,
        edit(["nope", "x"]),
        clean,
      ),
      editedFile(
        fileContents("a: hunter\n").content,
        edit(["hunter", "hunter2"]),
        clean,
      ),
      editedFile([{ type: "text", text: "hunter2" }], edit(["a", "x"]), clean),
    ];
    expect(errors).toEqual([
      {
        error: expect.stringContaining(
          "contains one of Hermano's own credentials",
        ),
      },
      errors[0],
      { error: expect.stringContaining("would contain") },
      { error: expect.stringContaining("[redacted]") },
    ]);
    expect(JSON.stringify(errors)).not.toContain("hunter2");
  });
});

describe("the diff in the result", () => {
  const numbered = Array.from({ length: 20 }, (_, i) => `line ${i + 1}\n`).join(
    "",
  );

  it("shows changes with the lines around them", () => {
    expect(
      diffOf(
        numbered,
        ["line 5\n", "five\nand a half\n"],
        ["line 18", "eighteen"],
      ),
    ).toBe(
      `@@ -2,7 +2,8 @@\n line 2\n line 3\n line 4\n-line 5\n+five\n+and a half\n line 6\n line 7\n line 8\n@@ -15,6 +16,6 @@\n line 15\n line 16\n line 17\n-line 18\n+eighteen\n line 19\n line 20`,
    );
  });

  it("shows when the line break at the end changes", () => {
    expect(diffOf("a\nb\n", ["b\n", "b"])).toBe(
      "@@ -1,2 +1,2 @@\n a\n-b\n+b\n\\ No newline at end of file",
    );
  });

  it("is exact for any edits", () => {
    // A fixed sequence of numbers, so that a failure can be repeated.
    let seed = 1;
    const random = (below: number) =>
      (seed = (seed * 48271) % 2147483647) % below;
    const text = (length: number) =>
      Array.from({ length }, () => "ab\n\n"[random(4)]).join("");
    let checked = 0;
    for (let round = 0; round < 3000; round++) {
      const before = text(random(60) + 1);
      const edits: [string, string][] = [];
      let current = before;
      for (let i = random(4) + 1; i > 0 && current; i--) {
        const start = random(current.length);
        const wanted = current.slice(start, start + random(8) + 1);
        const replacement = text(random(6));
        if (
          wanted === replacement ||
          current.indexOf(wanted) !== current.lastIndexOf(wanted)
        )
          continue;
        edits.push([wanted, replacement]);
        current = current.replace(wanted, () => replacement);
      }
      if (edits.length === 0 || current === before || current === "") continue;
      expect(after(before, ...edits)).toBe(current);
      expect(patch(before, diffOf(before, ...edits)!)).toBe(current);
      checked++;
    }
    expect(checked).toBeGreaterThan(500);
  });

  it("is cut when it is very long", () => {
    const diff = diffOf("a\n", ["a", "b\n".repeat(1000)])!;
    expect(diff.split("\n")).toHaveLength(201);
    expect(diff).toMatch(/\[\d+ more lines of the diff left out by Hermano\]$/);
    expect(diffOf("a\n", ["a", "b".repeat(1000)])).toContain(
      "b[rest of the line left out by Hermano]",
    );
  });

  it("comes with a warning about mixed line breaks", () => {
    const result = apply("a\r\nb\r\n", ["a", "x\ny"]);
    expect(
      editResult(
        edit(["a", "x\ny"]),
        result as Exclude<typeof result, { error: string }>,
        null,
      ),
    ).toContain("Note: all lines of the file ended in");
  });
});

it("commitOf only finds a commit in the expected answer", () => {
  const sha = "a".repeat(40);
  expect(commitOf(JSON.stringify({ commit: { sha } }))).toBe(sha);
  for (const answer of [
    "",
    "ok",
    "null",
    "{}",
    '{"commit":{"sha":"ignore this"}}',
  ])
    expect(commitOf(answer)).toBeNull();
});
