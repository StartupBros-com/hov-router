/**
 * Shared UTF-16 scalar checks for server-tool text.
 *
 * Do not point `replay-envelope.ts` at these. Its local `hasLoneSurrogate`
 * uses `<` / `>` on the next code unit. A trailing high surrogate makes
 * `charCodeAt` return `NaN`, and that comparison does not reject it. The
 * body below does.
 */

export function hasLoneSurrogate(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const codeUnit = value.charCodeAt(index);
		if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
			index += 1;
			continue;
		}
		if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) return true;
	}
	return false;
}

export function isScalarBoundary(text: string, index: number): boolean {
	if (index <= 0 || index >= text.length) return true;
	const previous = text.charCodeAt(index - 1);
	const current = text.charCodeAt(index);
	return !(
		previous >= 0xd800 &&
		previous <= 0xdbff &&
		current >= 0xdc00 &&
		current <= 0xdfff
	);
}
