// Ported from Orca (stablyai/orca @1a0b89f2, src/main/acp/acp-dialects/antigravity-dialect.ts, MIT). agy runs a
// `/name` anywhere in a text block that follows whitespace (Go's unicode.IsSpace), the name ending at the next
// whitespace, so typed text such as "/logout" or "then /swarm it" would run agy's own command. A zero-width space
// after the slash names no command; Orca reports that agy 1.5.25 drops it before the model reads the prompt. Paths
// keep their slashes. Apply it once, to the text actually sent: a second pass would escape again.
const COMMAND_SLASH = /(^|[\s\u0085])\/(?=[^\s\u0085/]+(?![^\s\u0085]))/g;

/** U+200B ZERO WIDTH SPACE, built from its code point: lint rewrites a string escape of it into the invisible character. */
export const ZWSP = String.fromCodePoint(0x200b);

export const escapeCommands = (text: string): string =>
	text.replace(COMMAND_SLASH, `$1/${ZWSP}`);
