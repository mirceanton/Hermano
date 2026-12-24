/** Characters that don't show, look like a plain space, or change the order in which the text around them shows. Line breaks are left alone. */
const DECEPTIVE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** Writes characters that could make text read as something else (control, format, bidi, zero-width) as \uXXXX. */
export function escapeDeceptive(text: string): string {
  return text.replace(DECEPTIVE, (char) => {
    if (char === " " || char === "\n") return char;
    return Array.from({ length: char.length }, (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase()}`).join("");
  });
}
