import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type Database from "better-sqlite3";

/** Makes containsText() and equalsIgnoringCase() work on a connection. SQLite's own lower() and LIKE only know the case of ASCII letters, but rule names and labels are free text. */
export function registerTextFunctions(sqlite: Database.Database): void {
  sqlite.function("unicode_lower", { deterministic: true }, (text) => (typeof text === "string" ? text.toLowerCase() : text));
}

/** Whether the text contains the search, whatever the case. Every character of the search stands for itself: there are no wildcards. */
export function containsText(text: SQLWrapper, search: string): SQL {
  return sql`instr(unicode_lower(${text}), ${search.toLowerCase()}) > 0`;
}

export function equalsIgnoringCase(text: SQLWrapper, value: string): SQL {
  return sql`unicode_lower(${text}) = ${value.toLowerCase()}`;
}
