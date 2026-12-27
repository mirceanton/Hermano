import { createHash } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { z } from "zod";

/**
 * Exact edits of files in a Git repository, through an MCP server whose tools take the arguments of the
 * GitHub MCP server. The model only says which text to replace: having to send the whole file, models change
 * other parts of it too.
 */

const MAX_EDITS = 50;
/** Of the diff that the model gets back. */
const CONTEXT_LINES = 3;
const MAX_DIFF_LINES = 200;
const MAX_LINE_LENGTH = 500;
/** How much of an unexpected answer of the server is passed on. */
const MAX_ANSWER_LENGTH = 300;
/** Occurrences of a text are counted up to here. */
const MAX_COUNT = 20;

/** Half a character can't be sent, and something else would arrive. */
const wholeCharacters = (value: string) => !/\p{Surrogate}/u.test(value);
const anyText = z
  .string()
  .refine(wholeCharacters, "contains half of a surrogate pair");
// Checked with refine() rather than regex(), which would end up as a `pattern` in the tool's definition: some LLM APIs refuse every request with one they don't support.
/** Ends up in a URL, so it must not lead elsewhere than it says. */
const urlPart = z
  .string()
  .refine(
    (value) =>
      /^[A-Za-z0-9._-]+$/.test(value) && value !== "." && value !== "..",
    "not a valid name",
  );

const editSchema = z.strictObject({
  owner: urlPart.describe("Owner of the repository."),
  repo: urlPart.describe("Name of the repository, without the owner."),
  branch: anyText
    .refine((branch) => /^\S+$/.test(branch), "must be the name of a branch")
    .describe(
      "The branch to read the file from and to commit to, e.g. `main`. It has to exist.",
    ),
  path: anyText
    .refine(
      (path) =>
        path.split("/").every((part) => !["", ".", ".."].includes(part)),
      "must be relative to the root of the repository, without empty, `.` or `..` parts",
    )
    .describe(
      "Path of an existing text file, from the root of the repository.",
    ),
  message: anyText
    .refine((message) => /\S/.test(message), "must not be empty")
    .describe("The commit message."),
  edits: z
    .array(
      z
        .strictObject({
          old_text: anyText
            .min(1, "must not be empty")
            .describe(
              "The text to replace, exactly as it is in the file, whitespace included. It has to occur exactly once: add surrounding lines if necessary.",
            ),
          new_text: anyText.describe(
            "The text to put in its place. Empty to remove it.",
          ),
        })
        .refine(
          (edit) => edit.old_text !== edit.new_text,
          "old_text and new_text are the same",
        ),
    )
    .min(1)
    .max(MAX_EDITS)
    .describe(
      "Replacements, made in this order, each in the result of the ones before. If one can't be made, none is.",
    ),
});
const EDIT_PARAMETERS = z.toJSONSchema(editSchema, { target: "draft-7" });

export type FileEdit = z.infer<typeof editSchema>;

/**
 * The name of the tool for a server. Those of servers' tools contain `__` (see offeredToolName) and this one
 * never does, so they can't be the same. A name that had to be changed gets a hash, to stay unique.
 */
export function editToolName(server: string): string {
  const plain = `edit_file_${server}`;
  if (/^[A-Za-z0-9_-]{1,64}$/.test(plain) && !plain.includes("__"))
    return plain;
  const hash = createHash("sha256").update(server).digest("hex").slice(0, 8);
  return `${plain
    .replace(/[^A-Za-z0-9-]+/g, "_")
    .slice(0, 54)
    .replace(/_+$/, "")}_${hash}`;
}

export function editDefinition(server: string): ChatCompletionFunctionTool {
  return {
    type: "function",
    function: {
      name: editToolName(server),
      description: `Change an existing text file in a Git repository of the MCP server "${server}" by replacing exact text, and commit it to a branch. Everything else in the file stays as it is. Use this rather than a tool that takes the whole file. The result shows what changed, so you don't need to read the file again. It can't create, delete or rename files.`,
      parameters: EDIT_PARAMETERS,
    },
  };
}

/** Checks the arguments of an edit; an error is worded for the model to correct. */
export function parseFileEdit(
  args: Record<string, unknown>,
): { edit: FileEdit } | { error: string } {
  const parsed = editSchema.safeParse(args);
  if (!parsed.success)
    return {
      error: `the edit was not accepted, and nothing was changed:\n${z.prettifyError(parsed.error)}`,
    };
  return { edit: parsed.data };
}

export const readArguments = ({ owner, repo, path, branch }: FileEdit) => ({
  owner,
  repo,
  path,
  ref: `refs/heads/${branch}`,
});

/** The arguments of the call that writes the file, without the `content` and `sha` that follow from reading it. */
export const knownWriteArguments = ({
  owner,
  repo,
  path,
  branch,
  message,
}: FileEdit) => ({ owner, repo, path, branch, message });

export interface EditedFile {
  before: string;
  after: string;
  /** Of the file before the edit. Written along, it makes the server refuse if the file has changed since. */
  sha: string;
  changes: Change[];
}

/**
 * Makes an edit in what the server answered when asked for the file. An error is worded for the model.
 * The file is refused if `clean` finds a credential in it: the model could otherwise find out about it, by
 * what matches or by cutting it in two, and Hermano never passes one to a tool.
 */
export function editedFile(
  content: CallToolResult["content"],
  { edits }: FileEdit,
  clean: (text: string) => string,
): EditedFile | { error: string } {
  const file = readFile(content);
  if ("unexpected" in file)
    return {
      error: `the server didn't return a text file as expected (${file.unexpected})${file.answer ? `. It answered: ${clean(file.answer).slice(0, MAX_ANSWER_LENGTH)}` : ""}`,
    };
  const { text: before, sha } = file;
  if (clean(before) !== before)
    return {
      error:
        "the file contains one of Hermano's own credentials, so it can't be edited with this tool",
    };

  let after = before;
  let changes: Change[] = [];
  for (const [i, { old_text, new_text }] of edits.entries()) {
    const position = after.indexOf(old_text);
    const which = edits.length > 1 ? ` of edit ${i + 1}` : "";
    if (position === -1)
      return {
        error: `old_text${which} was not found in the file${i > 0 ? " as the edits before it leave it" : ""}. ${notFoundHint(after, old_text)}`,
      };
    const count = countOccurrences(after, old_text);
    if (count > 1)
      return {
        error: `old_text${which} occurs ${count > MAX_COUNT ? `more than ${MAX_COUNT}` : count} times in the file. Add surrounding lines, so that it occurs exactly once`,
      };
    // Not replace(), which gives "$&" and the like in the new text a meaning.
    after =
      after.slice(0, position) +
      new_text +
      after.slice(position + old_text.length);
    changes = addChange(changes, position, old_text.length, new_text.length);
  }
  if (after === before)
    return {
      error: "the edits cancel each other out: the file would stay the same",
    };
  if (after === "") return { error: "the edits would leave the file empty" };
  if (clean(after) !== after)
    return {
      error: "the edited file would contain one of Hermano's own credentials",
    };
  return { before, after, sha, changes };
}

function notFoundHint(text: string, wanted: string): string {
  if (wanted.includes("\n") && text.includes(wanted.replace(/\r?\n/g, "\r\n")))
    return 'Lines in this file end in "\\r\\n": write them like that in old_text and new_text';
  return "It has to match exactly, including whitespace and line breaks: read the file again and copy the text from there";
}

/** Overlapping ones count too: it would be just as unclear which one is meant. */
function countOccurrences(text: string, wanted: string): number {
  let count = 0;
  for (
    let position = text.indexOf(wanted);
    position !== -1 && count <= MAX_COUNT;
    position = text.indexOf(wanted, position + 1)
  )
    count++;
  return count;
}

/**
 * The file in a result of the GitHub MCP server's get_file_contents: a text with the SHA of the file's blob, and the
 * file as an embedded resource. The text has to be exactly that: the server adds a note when it has read another
 * branch as the given one doesn't exist, and answers with something else for a symbolic link or if it only
 * found similar paths. The SHA is a hash of the content, which proves that nothing was cut off or altered on the way.
 */
function readFile(
  content: CallToolResult["content"],
): { text: string; sha: string } | { unexpected: string; answer?: string } {
  const texts = content.flatMap((item) =>
    item.type === "text" ? [item.text] : [],
  );
  const [resource, ...others] = content.flatMap((item) =>
    item.type === "resource" ? [item.resource] : [],
  );
  const answer = texts[0] ?? "";
  if (!resource)
    return { unexpected: "there is no file in its answer", answer };
  if (others.length > 0 || content.length !== 2 || texts.length !== 1)
    return { unexpected: "its answer has more than one part besides the file" };
  if (!("text" in resource))
    return { unexpected: "the file is binary", answer };
  const sha =
    /^successfully downloaded text file \(SHA: ([0-9a-f]{40}|[0-9a-f]{64})\)$/.exec(
      answer,
    )?.[1];
  if (!sha)
    return { unexpected: "it doesn't just give the SHA of the file", answer };
  if (blobSha(resource.text, sha.length) !== sha)
    return {
      unexpected:
        "the content doesn't match its SHA, so it was altered or cut off, or isn't UTF-8",
    };
  return { text: resource.text, sha };
}

/** What Git identifies a file's content by, in repositories with either kind of hash. */
function blobSha(text: string, length: number): string {
  const bytes = Buffer.from(text, "utf8");
  return createHash(length === 64 ? "sha256" : "sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

/** A part of the file that was replaced: from where to where it goes in the file before and after all edits. Everything between two of them is the same in both. */
interface Change {
  before: [start: number, end: number];
  after: [start: number, end: number];
}

/** Adds the replacement of `length` characters at a position in the current text to the changes so far, which are in order and don't touch. */
function addChange(
  changes: Change[],
  position: number,
  length: number,
  newLength: number,
): Change[] {
  const end = position + length;
  const grown = newLength - length;
  const earlier = changes.filter((change) => change.after[1] < position);
  const later = changes.filter((change) => change.after[0] > end);
  const touched = changes.slice(earlier.length, changes.length - later.length);
  /** How far a place after these changes has moved. */
  const shift = (last: Change | undefined) =>
    last ? last.after[1] - last.before[1] : 0;
  const [first, last] = [touched[0], touched.at(-1)];
  const startsBefore = !first || position < first.after[0];
  const endsAfter = !last || end > last.after[1];
  const merged: Change = {
    before: [
      startsBefore ? position - shift(earlier.at(-1)) : first.before[0],
      endsAfter ? end - shift(last ?? earlier.at(-1)) : last.before[1],
    ],
    after: [
      startsBefore ? position : first.after[0],
      (endsAfter ? end : last.after[1]) + grown,
    ],
  };
  return [
    ...earlier,
    merged,
    ...later.map(({ before, after }): Change => ({
      before,
      after: [after[0] + grown, after[1] + grown],
    })),
  ];
}

/** Lines with their line breaks, which are part of what can change. */
const toLines = (text: string): string[] =>
  text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** The changes as a unified diff, without a header. */
function diff({ before, after, changes }: EditedFile): string {
  // Whole lines. Between two changes both texts are the same, so they are widened by the same amount.
  const widened: Change[] = [];
  const lineStart = (text: string, position: number) =>
    text.lastIndexOf("\n", position - 1) + 1;
  const lineEnd = (text: string, position: number) =>
    text.indexOf("\n", position) + 1 || text.length;
  for (const change of changes) {
    const [start, afterStart] =
      change.before[0] === 0
        ? [0, 0]
        : [
            lineStart(before, change.before[0]),
            lineStart(after, change.after[0]),
          ];
    const wide: Change = {
      before: [start, lineEnd(before, change.before[1])],
      after: [afterStart, lineEnd(after, change.after[1])],
    };
    const previous = widened.at(-1);
    if (previous && wide.before[0] < previous.before[1])
      Object.assign(previous, {
        before: [previous.before[0], wide.before[1]],
        after: [previous.after[0], wide.after[1]],
      });
    else widened.push(wide);
  }

  const lines = toLines(before);
  const blocks = widened.flatMap((change) => {
    let removed = toLines(before.slice(...change.before));
    let added = toLines(after.slice(...change.after));
    let line = toLines(before.slice(0, change.before[0])).length;
    while (removed.length > 0 && removed[0] === added[0])
      [removed, added, line] = [removed.slice(1), added.slice(1), line + 1];
    while (removed.length > 0 && removed.at(-1) === added.at(-1))
      [removed, added] = [removed.slice(0, -1), added.slice(0, -1)];
    return removed.length + added.length > 0 ? [{ line, removed, added }] : [];
  });
  const hunks: (typeof blocks)[] = [];
  for (const block of blocks) {
    const previous = hunks.at(-1)?.at(-1);
    if (
      previous &&
      block.line - (previous.line + previous.removed.length) <=
        2 * CONTEXT_LINES
    )
      hunks.at(-1)!.push(block);
    else hunks.push([block]);
  }

  const output: string[] = [];
  let grown = 0;
  for (const hunk of hunks) {
    const start = Math.max(hunk[0]!.line - CONTEXT_LINES, 0);
    const last = hunk.at(-1)!;
    const end = Math.min(
      last.line + last.removed.length + CONTEXT_LINES,
      lines.length,
    );
    const growth = hunk.reduce(
      (sum, { removed, added }) => sum + added.length - removed.length,
      0,
    );
    const range = (from: number, count: number) =>
      `${count === 0 ? from : from + 1},${count}`;
    output.push(
      `@@ -${range(start, end - start)} +${range(start + grown, end - start + growth)} @@`,
    );
    let next = start;
    for (const { line, removed, added } of hunk) {
      output.push(
        ...lines.slice(next, line).map(diffLine(" ")),
        ...removed.map(diffLine("-")),
        ...added.map(diffLine("+")),
      );
      next = line + removed.length;
    }
    output.push(...lines.slice(next, end).map(diffLine(" ")));
    grown += growth;
  }
  if (output.length > MAX_DIFF_LINES)
    output.splice(
      MAX_DIFF_LINES,
      Infinity,
      `[${output.length - MAX_DIFF_LINES} more lines of the diff left out by Hermano]`,
    );
  return output.join("\n");
}

const diffLine = (sign: string) => (line: string) => {
  const text = line.replace(/\n$/, "");
  const shown =
    text.length > MAX_LINE_LENGTH
      ? `${text.slice(0, MAX_LINE_LENGTH)}[rest of the line left out by Hermano]`
      : text;
  return `${sign}${shown}${line.endsWith("\n") ? "" : "\n\\ No newline at end of file"}`;
};

/** The commit in the answer of the GitHub MCP server's create_or_update_file, if it is there. */
export function commitOf(answer: string): string | null {
  try {
    const sha = (JSON.parse(answer) as { commit?: { sha?: unknown } } | null)
      ?.commit?.sha;
    return typeof sha === "string" && /^[0-9a-f]{40,64}$/.test(sha)
      ? sha
      : null;
  } catch {
    return null;
  }
}

/** What the model is told about an edit that was made. */
export function editResult(
  { owner, repo, branch, path }: FileEdit,
  file: EditedFile,
  commit: string | null,
): string {
  const mixed =
    /\r\n/.test(file.before) &&
    !/(^|[^\r])\n/.test(file.before) &&
    /(^|[^\r])\n/.test(file.after);
  const note = mixed
    ? '\n\nNote: all lines of the file ended in "\\r\\n", but some of the new ones end in "\\n".'
    : "";
  return `The file was changed and committed to ${branch} of ${owner}/${repo}${commit ? ` as ${commit}` : ""}. Everything not shown here is as it was.${note}\n\n--- a/${path}\n+++ b/${path}\n${diff(file)}`;
}
