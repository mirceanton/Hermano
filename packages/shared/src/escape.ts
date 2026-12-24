/** Characters that don't show, look like a plain space, or change the order in which the text around them shows. Line breaks are left alone. */
const DECEPTIVE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** Writes characters that could make text read as something else (control, format, bidi, zero-width) as \uXXXX. */
export function escapeDeceptive(text: string): string {
  return text.replace(DECEPTIVE, (char) => {
    if (char === " " || char === "\n") return char;
    return Array.from({ length: char.length }, (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase()}`).join("");
  });
}

/** Scripts that need zero-width (non-)joiners to be spelled correctly. */
const JOINING = "[\\p{scx=Arab}\\p{scx=Syrc}\\p{scx=Deva}\\p{scx=Beng}\\p{scx=Guru}\\p{scx=Gujr}\\p{scx=Orya}\\p{scx=Taml}\\p{scx=Telu}\\p{scx=Knda}\\p{scx=Mlym}\\p{scx=Sinh}\\p{scx=Khmr}\\p{scx=Mymr}]";
/** Characters that escapeDeceptive() writes out but ordinary text needs: tabs and other spaces, joiners in such a script, and what emoji are composed with. */
const ORDINARY = [
  "\\t|\\p{Zs}",
  `(?<=${JOINING})[\\u200C\\u200D]`,
  "(?<=[\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\uFE0F])\\u200D(?=\\p{Extended_Pictographic})",
  "(?<=\\p{Extended_Pictographic})[\\uFE0E\\uFE0F]|\\uFE0F(?=\\u20E3)",
].join("|");
const ORDINARY_OR_DECEPTIVE = new RegExp(`(${ORDINARY})|${DECEPTIVE.source}`, "gu");

/** escapeDeceptive() for text in a natural language, which stays readable in any of them. For anything that is executed as shown, use the strict one. */
export function escapeDeceptiveProse(text: string): string {
  return text.replaceAll("\r\n", "\n").replace(ORDINARY_OR_DECEPTIVE, (char, ordinary?: string) => ordinary ?? escapeDeceptive(char));
}
