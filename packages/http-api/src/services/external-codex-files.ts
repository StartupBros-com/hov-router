import { createReadStream } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { createZstdDecompress } from "node:zlib";

export interface CodexUsageFile {
	path: string;
	home: string;
	sourceDir: string;
}
async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}
export interface CodexMinDate {
	year: number;
	month: number;
	day: number;
}
export interface CodexDiscoveryOptions {
	onUnreadable?: (dir: string, error: unknown) => void;
	/** When set, skips descending into dated `YYYY/MM/DD` directories strictly older than this date. */
	minDate?: CodexMinDate;
}
const YEAR_DIR_RE = /^\d{4}$/;
const MONTH_DIR_RE = /^(?:0[1-9]|1[0-2])$/;
const DAY_DIR_RE = /^(?:0[1-9]|[12]\d|3[01])$/;

async function collect(
	dir: string,
	options: CodexDiscoveryOptions,
	datePrefix: readonly number[] | null = [],
): Promise<string[]> {
	const files: string[] = [];
	let entries: import("node:fs").Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return files;
		options.onUnreadable?.(dir, error);
		return files;
	}
	const minDate = options.minDate;
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			let nextPrefix: readonly number[] | null = null;
			if (minDate && datePrefix !== null) {
				if (datePrefix.length === 0 && YEAR_DIR_RE.test(entry.name)) {
					const year = Number(entry.name);
					if (year < minDate.year) continue;
					nextPrefix = [year];
				} else if (datePrefix.length === 1 && MONTH_DIR_RE.test(entry.name)) {
					const year = datePrefix[0];
					const month = Number(entry.name);
					if (year === minDate.year && month < minDate.month) continue;
					nextPrefix = [year, month];
				} else if (datePrefix.length === 2 && DAY_DIR_RE.test(entry.name)) {
					const year = datePrefix[0];
					const month = datePrefix[1];
					const day = Number(entry.name);
					if (
						year === minDate.year &&
						month === minDate.month &&
						day < minDate.day
					)
						continue;
					nextPrefix = null;
				}
			}
			files.push(...(await collect(path, options, nextPrefix)));
		} else if (
			entry.isFile() &&
			/\.jsonl(?:\.zst)?$/.test(basename(path)) &&
			!/^(?:auth|credentials{0,1}|secrets{0,1})(?:[.\-_]|$)/i.test(
				basename(path),
			)
		)
			files.push(path);
	}
	return files.sort();
}
/** Mirrors ccusage v20.0.19 paths.rs, with the additional compressed-twin rule. */
export async function discoverCodexFiles(
	homes: readonly string[],
	options: CodexDiscoveryOptions = {},
): Promise<CodexUsageFile[]> {
	const out: CodexUsageFile[] = [];
	const seen = new Set<string>();
	for (const home of new Set(homes.map((path) => resolve(path)))) {
		const sessions = join(home, "sessions");
		const archived = join(home, "archived_sessions");
		const roots = [];
		if (await exists(sessions)) roots.push(sessions);
		if (await exists(archived)) roots.push(archived);
		if (!roots.length) roots.push(home);
		const groups = await Promise.all(
			roots.map(async (sourceDir) => ({
				sourceDir,
				files: await collect(sourceDir, options),
			})),
		);

		for (const group of groups) {
			const fileSet = new Set(group.files);
			for (const path of group.files) {
				const rel = relative(group.sourceDir, path);
				const logical = rel.replace(/\.zst$/, "");
				if (path.endsWith(".zst") && fileSet.has(path.slice(0, -4))) continue;
				const key = `${home}\0${logical}`;
				if (seen.has(key)) continue;
				seen.add(key);
				out.push({ path, sourceDir: group.sourceDir, home });
			}
		}
	}
	return out;
}
/** Only opens selected rollout files. Message bodies are never retained. */
export async function* streamCodexLines(path: string): AsyncGenerator<string> {
	const file = createReadStream(path);
	const input = path.endsWith(".zst")
		? file.pipe(createZstdDecompress())
		: file;
	// Forward file failures to the transform so iteration rejects rather than hanging.
	if (input !== file) file.on("error", (error) => input.destroy(error));
	input.setEncoding("utf8");
	let pending = "";
	let count = 0;
	try {
		for await (const chunk of input) {
			pending += String(chunk);
			let start = 0;
			let newline = pending.indexOf("\n", start);
			while (newline >= 0) {
				const end =
					newline > start && pending.charCodeAt(newline - 1) === 13
						? newline - 1
						: newline;
				yield pending.slice(start, end);
				start = newline + 1;
				if (++count % 256 === 0)
					await new Promise<void>((resolve) => setImmediate(resolve));
				newline = pending.indexOf("\n", start);
			}
			if (start > 0) pending = pending.slice(start);
		}
		if (pending) yield pending;
	} finally {
		input.destroy();
		file.destroy();
	}
}
