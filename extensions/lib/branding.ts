import { readFileSync } from "node:fs";

let cached: string | undefined;

/** The wordmark shipped in `assets/`; an absent file must not break a command. */
export function logoText(): string {
  if (cached !== undefined) return cached;
  try {
    cached = readFileSync(new URL("../../assets/mistral-logo.txt", import.meta.url), "utf8")
      .replaceAll("\r\n", "\n")
      .trimEnd();
  } catch {
    cached = "";
  }
  return cached;
}

/** Command output with the wordmark above it, or the text alone. */
export function withLogo(text: string): string {
  const logo = logoText();
  return logo ? `${logo}\n\n${text}` : text;
}
