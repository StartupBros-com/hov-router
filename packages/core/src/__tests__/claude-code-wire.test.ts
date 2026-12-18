import { describe, expect, it } from "bun:test";
import {
	classifyAdapterSideRequest,
	classifyClaudeCodeRequest,
	claudeCodeSystemText,
	extractClaudeCodeBillingFields,
	extractClaudeCodeEntrypoint,
	hasReminderTagAtEdge,
	isClaudeCodeCompactionRequest,
	isClaudeCodeMainThreadRequest,
	isClaudeCodeRecapRequest,
	isClaudeCodeSubagentRequest,
	isClaudeCodeTitleRequest,
	stripBlockReminders,
	stripMessageReminders,
	stripSystemReminders,
} from "../claude-code-wire";

const TOOL = {
	name: "Bash",
	description: "Run command",
	input_schema: { type: "object", properties: {} },
};

const RECAP_TEXT =
	"The user stepped away and is coming back. Recap in under 40 words, 1-2 plain sentences, no markdown.";
const COMPACT_CRITICAL_TEXT =
	"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour task is to create a detailed summary of the conversation so far.";
const COMPACT_SUMMARY_TEXT =
	"Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests.";

describe("stripSystemReminders", () => {
	// Claude Code writes a block with each tag alone on its own line.
	const block = (inner: string) =>
		`<system-reminder>\n${inner}\n</system-reminder>`;

	it("removes a whole block whose own text names the opening tag", () => {
		const one = block(
			"Memory: notes inside <system-reminder> blocks are background context.",
		);
		expect(stripSystemReminders(one)).toBe("");
		expect(stripSystemReminders(`please fix the bug\n${one}`)).toBe(
			"please fix the bug\n",
		);
		const two = block(
			"A <system-reminder> opens a block.\nSo <system-reminder> is its tag.",
		);
		expect(stripSystemReminders(`${two}\nfix it`)).toBe("\nfix it");
	});

	it("removes a whole block whose own text names the closing tag mid-line or holds a one-line block", () => {
		const closing = block(
			"A block ends with </system-reminder> on a line of its own.\nMORE_CONTEXT",
		);
		expect(stripSystemReminders(`${closing}\nfix it`)).toBe("\nfix it");
		const example = block(
			"Example: <system-reminder>x</system-reminder> is a block.\nMORE_CONTEXT",
		);
		expect(stripSystemReminders(`${example}\nfix it`)).toBe("\nfix it");
	});

	it("removes a whole one-line block whose own text names the opening tag", () => {
		const oneLine =
			"<system-reminder>note mentions <system-reminder> tag</system-reminder>";
		expect(stripSystemReminders(`${oneLine}\nfix`)).toBe("\nfix");
		expect(stripSystemReminders(`fix\r\n${oneLine}\r\nit`)).toBe(
			"fix\r\n\r\nit",
		);
		// Two one-line blocks with typed words between them: the words stay.
		expect(
			stripSystemReminders(
				"<system-reminder>a</system-reminder> keep <system-reminder>b</system-reminder>",
			),
		).toBe(" keep ");
		// A typed line that only starts with the tag is not a block.
		const typed = "<system-reminder> is the tag my hook prints";
		expect(stripSystemReminders(`${typed}\n${oneLine}`)).toBe(`${typed}\n`);
	});

	it("removes a block inside a block, and two blocks in a row", () => {
		const nested = block(`outer\n${block("inner")}\nouter again`);
		expect(stripSystemReminders(`${nested}\ntyped`)).toBe("\ntyped");
		expect(stripSystemReminders(`${block("a")}\n${block("b")}\ntyped`)).toBe(
			"\n\ntyped",
		);
		expect(stripSystemReminders(block("a").replaceAll("\n", "\r\n"))).toBe("");
	});

	it("keeps typed lines that hold only a tag when no block pairs with them", () => {
		const typed =
			"I see this line in my prompt:\n<system-reminder>\nwhat is it?";
		expect(stripSystemReminders(typed)).toBe(typed);
		expect(stripSystemReminders(`${typed}\n${block("ctx")}`)).toBe(
			`${typed}\n`,
		);
		const closer = "and this one:\n</system-reminder>\nwhy?";
		expect(stripSystemReminders(closer)).toBe(closer);
	});

	it("known limit: a block whose own text has the opening tag alone on a line keeps its first part", () => {
		// The closing line pairs with the nearest opening line. The outer opening tag then has nothing to pair with
		// and stays, with the text under it. Pairing the closing line with the first opening line instead would take
		// the typed words in the test above, which is the loss #1294 reported.
		const text =
			"<system-reminder>\nhead\n<system-reminder>\ntail\n</system-reminder>\ntyped";
		expect(stripSystemReminders(text)).toBe("<system-reminder>\nhead\n\ntyped");
	});

	it("cuts the blocks out of the text as given: a tag that a removal puts together stays text", () => {
		// Before #1317 the removal repeated until nothing changed, and this gave "z". The repeat is what paired
		// leftover tags across typed words, so there is one cut now and the tag it assembles is not read again.
		const halves =
			"<system-rem<system-reminder>x</system-reminder>inder>y</system-reminder>z";
		expect(stripSystemReminders(halves)).toBe(
			"<system-reminder>y</system-reminder>z",
		);
	});

	it("keeps the words between tags that do not make a block, in any order of tags (#1317)", () => {
		// Two opening tags before two closing tags: only the inner pair is a block. Taking the outer pair as well
		// dropped "delta", which the code before #1294's fix kept.
		expect(
			stripSystemReminders(
				"alpha <system-reminder> bravo <system-reminder> charlie </system-reminder> delta </system-reminder> echo",
			),
		).toBe("alpha <system-reminder> bravo  delta </system-reminder> echo");
		// A closing tag pairs with the opening tag right before it, never with an earlier one.
		expect(
			stripSystemReminders(
				"a </system-reminder> b <system-reminder> c <system-reminder> d </system-reminder> e </system-reminder> f",
			),
		).toBe(
			"a </system-reminder> b <system-reminder> c  e </system-reminder> f",
		);
		// A block Claude Code wrote between two typed mentions goes whole and does not pair them up.
		const text = `the <system-reminder> tag opens\n${block("INJECTED")}\nand </system-reminder> closes`;
		expect(stripSystemReminders(text)).toBe(
			"the <system-reminder> tag opens\n\nand </system-reminder> closes",
		);
	});

	it("removes a one-line block that holds a whole block, and keeps the words between two one-line blocks", () => {
		const nested =
			"<system-reminder>a <system-reminder>b</system-reminder> c <system-reminder>d</system-reminder> e</system-reminder>";
		expect(stripSystemReminders(`typed\n${nested}\nmore`)).toBe(
			"typed\n\nmore",
		);
		// Two blocks on one line do not nest as one, whatever the second holds.
		expect(
			stripSystemReminders(
				"<system-reminder>a</system-reminder> keep <system-reminder>b <system-reminder>c</system-reminder> d</system-reminder>",
			),
		).toBe(" keep <system-reminder>b  d</system-reminder>");
		// A line with a second closing tag whose tags do not nest back to its first one is not one block either:
		// only the innermost pair goes.
		expect(
			stripSystemReminders(
				"<system-reminder>a <system-reminder>b <system-reminder>c</system-reminder> d</system-reminder>",
			),
		).toBe("<system-reminder>a <system-reminder>b  d</system-reminder>");
	});

	// Every order of up to six tags, with a different word between each two, before the first and after the last.
	const OPEN = "<system-reminder>";
	const CLOSE = "</system-reminder>";
	const ordersOfTags = function* (most: number): Generator<boolean[]> {
		for (let count = 1; count <= most; count++)
			for (let bits = 0; bits < 1 << count; bits++)
				yield Array.from({ length: count }, (_, i) => ((bits >> i) & 1) === 0);
	};

	it("inside a line, removes exactly each opening tag whose next tag is a closing tag, with the words between", () => {
		let cases = 0;
		for (const opens of ordersOfTags(6)) {
			const given: string[] = ["w0"];
			const wanted: string[] = ["w0"];
			opens.forEach((open, i) => {
				const tag = open ? OPEN : CLOSE;
				given.push(tag, `w${i + 1}`);
				// A removed block leaves the space that stood on each side of it.
				if (open && opens[i + 1] === false) wanted.push("");
				else if (!open && i > 0 && opens[i - 1]) wanted.push(`w${i + 1}`);
				else wanted.push(tag, `w${i + 1}`);
			});
			expect(stripSystemReminders(given.join(" "))).toBe(wanted.join(" "));
			cases++;
		}
		expect(cases).toBe(126);
	});

	it("drops a word the loop before #1294's fix kept only between an opening tag that begins a line and a closing tag that ends one", () => {
		// The loop this function replaced: remove from the first opening tag to the first closing tag after it,
		// until one of them is missing.
		const before = (text: string): string => {
			let out = text;
			for (;;) {
				const start = out.indexOf(OPEN);
				if (start < 0) return out;
				const end = out.indexOf(CLOSE, start);
				if (end < 0) return out.slice(0, start);
				out = out.slice(0, start) + out.slice(end + CLOSE.length);
			}
		};
		let cases = 0;
		let lostInsideBlock = 0;
		const lostOutside: string[] = [];
		for (const opens of ordersOfTags(6)) {
			const count = opens.length;
			// Each tag alone on its line or inside one, with and without a word before the first and after the last.
			for (let layout = 0; layout < 1 << count; layout++) {
				const alone = opens.map((_, i) => ((layout >> i) & 1) === 1);
				for (const lead of [true, false]) {
					for (const trail of [true, false]) {
						let text = lead ? "w0" : "";
						opens.forEach((open, i) => {
							const tag = open ? OPEN : CLOSE;
							const word = i < count - 1 || trail ? `w${i + 1}` : "";
							if (alone[i])
								text += `${text ? "\n" : ""}${tag}${word ? `\n${word}` : ""}`;
							else text += `${text ? " " : ""}${tag}${word ? ` ${word}` : ""}`;
						});
						const old = before(text);
						const now = stripSystemReminders(text);
						// A written block lies between an opening tag that begins a line and a closing tag that ends
						// one; this check takes any word between two such tags as inside. Word w stands after tag w-1
						// and before tag w.
						const begins = (i: number) =>
							opens[i] && (alone[i] || (i === 0 && !lead));
						const ends = (i: number) =>
							!opens[i] && (alone[i] || (i === count - 1 && !trail));
						for (let w = 0; w <= count; w++) {
							if (!old.includes(`w${w}`) || now.includes(`w${w}`)) continue;
							const inside =
								opens.some((_, i) => i < w && begins(i)) &&
								opens.some((_, i) => i >= w && ends(i));
							if (inside) lostInsideBlock++;
							else lostOutside.push(`w${w} of ${JSON.stringify(text)}`);
						}
						cases++;
					}
				}
			}
		}
		expect(lostOutside).toEqual([]);
		expect(cases).toBe(21840);
		// Words do go between such tags, so the check above is not passing for want of cases.
		expect(lostInsideBlock).toBeGreaterThan(0);
	});

	it("tells a block with a tag at an edge from one with other text on both sides of its tags", () => {
		expect(hasReminderTagAtEdge(block("ctx"))).toBe(true);
		expect(hasReminderTagAtEdge(`  ${block("ctx")}\n`)).toBe(true);
		expect(hasReminderTagAtEdge(`fix the bug\n${block("ctx")}`)).toBe(true);
		expect(hasReminderTagAtEdge("<system-reminder> is a tag")).toBe(true);
		expect(hasReminderTagAtEdge(`before\n${block("ctx")}\nafter`)).toBe(false);
		expect(hasReminderTagAtEdge("no tag here")).toBe(false);
		// The closing tag at the start, or the opening tag at the end, is not a block's edge.
		expect(
			hasReminderTagAtEdge("</system-reminder> ends it, <system-reminder>"),
		).toBe(false);
	});

	it("takes time that grows with the text, not with its tags times the text", () => {
		const closers = "line of text\n</system-reminder>".repeat(16000);
		const openers = `${"a <system-reminder> b\n".repeat(16000)}</system-reminder>`;
		const inline = "<system-reminder>x</system-reminder>".repeat(16000);
		const began = performance.now();
		expect(stripSystemReminders(closers)).toBe(closers);
		expect(stripSystemReminders(openers).length).toBeLessThan(openers.length);
		expect(stripSystemReminders(inline)).toBe("");
		expect(performance.now() - began).toBeLessThan(400);
	});

	it("removes complete blocks, nested ones included, and keeps a typed mention of the tag", () => {
		expect(stripSystemReminders("a<system-reminder>x</system-reminder>b")).toBe(
			"ab",
		);
		expect(
			stripSystemReminders(
				"<system-reminder>a <system-reminder>b</system-reminder> c</system-reminder>",
			),
		).toBe("");
		// An unclosed tag (typed mention) is kept with its text, and a real block after it is still removed.
		expect(
			stripSystemReminders(
				"mention <system-reminder> tag. real:<system-reminder>ctx</system-reminder> keep",
			),
		).toBe("mention <system-reminder> tag. real: keep");
		expect(stripSystemReminders("only a mention <system-reminder> here")).toBe(
			"only a mention <system-reminder> here",
		);
	});
});

describe("stripBlockReminders", () => {
	const OPEN = "<system-reminder>";
	const CLOSE = "</system-reminder>";
	const PAIR = `${OPEN}x${CLOSE}`;
	// Reminders in layouts Claude Code is not known to write. Each holds a whole block in its own text.
	const OFF_LAYOUT: Array<[string, string]> = [
		[
			"the opening tag shares its line",
			`${OPEN}Context line one\nSee ${PAIR} for the shape\nINJECTED\n${CLOSE}`,
		],
		[
			"a blank follows the closing tag",
			`${OPEN}\nNote. Example: ${PAIR} is a block.\nINJECTED\n${CLOSE} `,
		],
		[
			"a tab follows the closing tag",
			`${OPEN}\nNote. Example: ${PAIR} is a block.\nINJECTED\n${CLOSE}\t`,
		],
		[
			"CRLF line ends, and a lone CR after the closing tag",
			`${OPEN}\r\nNote. Example: ${PAIR} is a block.\r\nINJECTED\r\n${CLOSE}\r`,
		],
		[
			"two blocks back to back on one line",
			`${OPEN}INJECTED ${PAIR} end${CLOSE}${OPEN}second note${CLOSE}`,
		],
		[
			"the opening tag shares its line, with CRLF line ends",
			`${OPEN}Context line one\r\nSee ${PAIR} for the shape\r\nINJECTED\r\n${CLOSE}\r`,
		],
		[
			"the first line ends with the block it holds",
			`${OPEN}See ${PAIR}\nINJECTED\n${CLOSE}`,
		],
	];

	it("removes a reminder whole in any layout, with the blocks its own text holds", () => {
		for (const [layout, reminder] of OFF_LAYOUT) {
			expect([layout, stripBlockReminders(reminder)]).toEqual([layout, ""]);
			// Blank edges are trimmed before the block is read, so a blank before the opening tag changes nothing.
			expect([layout, stripBlockReminders(`  ${reminder}`)]).toEqual([
				layout,
				"",
			]);
			expect([layout, stripBlockReminders(`fix the bug\n${reminder}`)]).toEqual(
				[layout, "fix the bug"],
			);
			expect([layout, stripBlockReminders(`${reminder}\nfix the bug`)]).toEqual(
				[layout, "fix the bug"],
			);
			// The plain strip takes the inner block alone and leaves the reminder standing, which is why a whole
			// text block of a user message goes through this function instead.
			expect([
				layout,
				stripSystemReminders(reminder).includes("INJECTED"),
			]).toEqual([layout, true]);
		}
	});

	it("lets the recap prompt behind such a reminder in the same block be seen", () => {
		for (const [layout, reminder] of OFF_LAYOUT) {
			const body = {
				tools: [TOOL],
				messages: [
					{ role: "user", content: "hi" },
					{ role: "assistant", content: "yo" },
					{
						role: "user",
						content: [{ type: "text", text: `${reminder}\n${RECAP_TEXT}` }],
					},
				],
			};
			expect([layout, classifyClaudeCodeRequest(body, new Headers())]).toEqual([
				layout,
				"fork_recap",
			]);
		}
	});

	it("gives a block with no reminder-shaped stretch the plain strip, so the words between mentions stay", () => {
		// Typed text that ends with a tag: no line starts with the opening tag.
		expect(
			stripBlockReminders(
				`alpha ${OPEN} bravo ${OPEN} charlie ${CLOSE} delta ${CLOSE}`,
			),
		).toBe(`alpha ${OPEN} bravo  delta ${CLOSE}`);
		// Typed text that begins with a tag: no closing tag ends a line.
		expect(
			stripBlockReminders(
				`${OPEN} bravo ${OPEN} charlie ${CLOSE} delta ${CLOSE} echo`,
			),
		).toBe(`${OPEN} bravo  delta ${CLOSE} echo`);
		expect(stripBlockReminders("  a typed line \n")).toBe("a typed line");
	});

	it("known limit: typed text laid out like a reminder goes like one", () => {
		// A line that starts with the opening tag, and a closing tag that ends a line. The request does not say
		// who wrote a block, so the tags pair by nesting and the words inside the outer pair go.
		expect(
			stripBlockReminders(
				`${OPEN} bravo ${OPEN} charlie ${CLOSE} delta ${CLOSE}`,
			),
		).toBe("");
		expect(
			stripBlockReminders(
				`${OPEN} bravo\n${OPEN} charlie ${CLOSE} delta ${CLOSE}\nwhy?`,
			),
		).toBe("why?");
		// One such stretch anywhere in the block, here a reminder after the typed words, and every tag in the block
		// pairs by nesting: the typed words between the two closing tags go, as they did before this change.
		expect(
			stripBlockReminders(
				`alpha ${OPEN} bravo ${OPEN} charlie ${CLOSE} delta ${CLOSE} echo\n${OPEN}\nINJECTED\n${CLOSE}`,
			),
		).toBe("alpha  echo");
	});

	it("drops a block laid out as Claude Code lays out a reminder whole, whatever tags its own text holds", () => {
		// The first line is the opening tag alone and the last line is the closing tag alone. The text between is
		// not escaped, so it can hold either tag alone on a line. Before #1315 such a block was dropped for
		// beginning with the tag; taking it apart instead let part of the reminder through as typed words.
		const FRAMED: Array<[string, string]> = [
			[
				"a closing tag alone on a line",
				`${OPEN}\nhead\n${CLOSE}\nINJECTED\n${CLOSE}`,
			],
			[
				"an opening tag alone on a line",
				`${OPEN}\nINJECTED\nwrap a note with\n${OPEN}\nmore\n${CLOSE}`,
			],
			[
				"a closing line and then an opening line",
				`${OPEN}\nhead\n${CLOSE}\nINJECTED\n${OPEN}\ntail\n${CLOSE}`,
			],
			[
				"a closing tag alone on a line, with CRLF line ends",
				`${OPEN}\r\nhead\r\n${CLOSE}\r\nINJECTED\r\n${CLOSE}`,
			],
		];
		for (const [inside, reminder] of FRAMED) {
			expect([inside, stripBlockReminders(reminder)]).toEqual([inside, ""]);
			expect([inside, stripBlockReminders(`\n ${reminder}\n`)]).toEqual([
				inside,
				"",
			]);
		}
	});

	it("the cost of that rule: typed words in the same layout go with the block", () => {
		// No reading of the text tells these from a reminder: the block's first line is the opening tag alone and
		// its last line is the closing tag alone.
		expect(
			stripBlockReminders(`${OPEN}\nis this tag safe to print?\n${CLOSE}`),
		).toBe("");
		// Typed lines between two reminders in one block. In the captured requests each reminder was a block of
		// its own, and so was the typed text.
		expect(
			stripBlockReminders(
				`${OPEN}\nnote\n${CLOSE}\nfix the bug\n${OPEN}\nnote\n${CLOSE}`,
			),
		).toBe("");
	});

	it("still takes apart a block that is not one reminder, and keeps its typed words", () => {
		// A pair inside the line at each end, typed words between: every tag pairs off and nothing is left over.
		expect(stripBlockReminders(`${PAIR} typed words ${PAIR}`)).toBe(
			"typed words",
		);
		expect(stripBlockReminders(`${PAIR} typed words\nmore typed ${PAIR}`)).toBe(
			"typed words\nmore typed",
		);
		// The same layout with typed words that name a tag: a captured typed message had a pair at each edge and
		// no captured reminder did, so a tag left over does not drop the block.
		expect(
			stripBlockReminders(`${PAIR} use ${CLOSE} to close a block ${PAIR}`),
		).toBe(`use ${CLOSE} to close a block`);
		// A typed message that begins with the tag and does not end with the closing one.
		const typed = `${OPEN}\nis this tag safe to print?`;
		expect(stripBlockReminders(typed)).toBe(typed);
		// A reminder with typed words after it in the same block is not a block of its own, so the typed words stay.
		// Known leak, not wanted behaviour: this reminder's own text has the closing tag alone on a line, and the
		// text after that line comes through too. Only the typed words are pinned here.
		expect(
			stripBlockReminders(
				`${OPEN}\nhead\n${CLOSE}\nINJECTED\n${CLOSE}\nfix the bug`,
			),
		).toContain("fix the bug");
	});

	it("keeps a one-line block with more opening tags than closing ones open for a closing tag further on", () => {
		// An opening tag still waiting pairs first, and takes the one-line block with it.
		expect(
			stripBlockReminders(
				`${OPEN}head\n${OPEN}${OPEN}x${CLOSE}\ntail\n${CLOSE}`,
			),
		).toBe("");
		// With no closing tag further on, the one-line block goes alone.
		expect(stripBlockReminders(`${OPEN}See ${PAIR}\ntyped words`)).toBe(
			"typed words",
		);
		// Known limit: the closing tag further on can be a typed mention, and the words before it go with it.
		expect(
			stripBlockReminders(`${OPEN}See ${PAIR}\ntyped ${CLOSE} words`),
		).toBe("words");
		// A one-line block that went with the pair around it is no longer open: a closing tag after that pair is
		// kept as text.
		expect(
			stripBlockReminders(
				`${OPEN}head\n${OPEN}${OPEN}x${CLOSE}\ntail\n${CLOSE}\ntyped ${CLOSE} words`,
			),
		).toBe(`typed ${CLOSE} words`);
	});

	it("takes every word the plain strip takes, and gives the same text when the block holds no reminder-shaped stretch", () => {
		// A stretch: a line that starts with the opening tag, with a closing tag ending that line or a later one,
		// blanks after it aside.
		const holdsStretch = (text: string): boolean => {
			const start = text.startsWith(OPEN) ? 0 : text.indexOf(`\n${OPEN}`);
			if (start < 0) return false;
			for (
				let at = text.indexOf(CLOSE, start);
				at >= 0;
				at = text.indexOf(CLOSE, at + CLOSE.length)
			) {
				const rest = text.slice(at + CLOSE.length).split("\n")[0] as string;
				if (rest.trim() === "") return true;
			}
			return false;
		};
		let cases = 0;
		let withStretch = 0;
		const wrong: string[] = [];
		// Every sequence of up to seven of: opening tag, closing tag, a word, a line break, a space.
		const walk = (text: string, words: string[], left: number): void => {
			if (text.includes(OPEN) || text.includes(CLOSE)) {
				cases++;
				const plain = stripSystemReminders(text.trim()).trim();
				const whole = stripBlockReminders(text);
				if (words.some((w) => whole.includes(w) && !plain.includes(w)))
					wrong.push(
						`keeps more than the plain strip: ${JSON.stringify(text)}`,
					);
				if (holdsStretch(text.trim())) withStretch++;
				else if (whole !== plain)
					wrong.push(`differs with no stretch: ${JSON.stringify(text)}`);
			}
			if (left === 0) return;
			const word = `w${words.length}q`;
			walk(text + OPEN, words, left - 1);
			walk(text + CLOSE, words, left - 1);
			walk(text + word, [...words, word], left - 1);
			walk(`${text}\n`, words, left - 1);
			walk(`${text} `, words, left - 1);
		};
		walk("", [], 7);
		expect(wrong).toEqual([]);
		expect(cases).toBe(94_376);
		expect(withStretch).toBeGreaterThan(0);
	});

	it("takes time that grows with the block, not with its tags times the block", () => {
		// Opening tags that never close, pairs inside one outer pair, and one-line blocks left open.
		const open = `${`${OPEN} b\n`.repeat(16000)}${CLOSE}`;
		const pairs = `${OPEN} first\n${`y ${PAIR}\n`.repeat(16000)}${CLOSE}`;
		const leftOpen = `${`${OPEN}${PAIR}\n`.repeat(16000)}${`${CLOSE}\n`.repeat(16000)}`;
		const began = performance.now();
		expect(stripBlockReminders(open).length).toBeLessThan(open.length);
		expect(stripBlockReminders(pairs)).toBe("");
		expect(stripBlockReminders(leftOpen)).toBe("");
		expect(performance.now() - began).toBeLessThan(400);
	});
});

describe("stripMessageReminders", () => {
	const OPEN = "<system-reminder>";
	const CLOSE = "</system-reminder>";
	const between = (typed: string) =>
		`${OPEN}\nnote\n${CLOSE}\n${typed}\n${OPEN}\nnote\n${CLOSE}`;

	it("keeps the words between two reminders in the newest message's string", () => {
		// The classifier reads only the newest message. Its string can hold a prompt and what was added around it,
		// so its first and last lines do not mark it as one reminder.
		expect(stripMessageReminders(between("fix the bug"))).toBe("fix the bug");
		expect(stripMessageReminders(`  ${between("fix the bug")}\n`)).toBe(
			"fix the bug",
		);
		// The same text as one block of a list is one reminder.
		expect(stripBlockReminders(between("fix the bug"))).toBe("");
	});

	it("gives a string the same text a block gets when the string is not laid out as one reminder", () => {
		for (const text of [
			"a typed line",
			`fix the bug\n${OPEN}\nnote\n${CLOSE}`,
			`${OPEN}\nnote\n${CLOSE}\nfix the bug`,
			`alpha ${OPEN} bravo ${OPEN} charlie ${CLOSE} delta ${CLOSE}`,
			`${OPEN}\nis this tag safe to print?`,
		])
			expect([text, stripMessageReminders(text)]).toEqual([
				text,
				stripBlockReminders(text),
			]);
	});

	it("lets the classifier see a recap or compaction prompt between two reminders in a string", () => {
		const turn = (content: unknown) => ({
			tools: [TOOL],
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "yo" },
				{ role: "user", content },
			],
		});
		expect(
			classifyClaudeCodeRequest(turn(between(RECAP_TEXT)), new Headers()),
		).toBe("fork_recap");
		expect(
			classifyClaudeCodeRequest(
				turn(between(COMPACT_CRITICAL_TEXT)),
				new Headers(),
			),
		).toBe("fork_compact");
		// Sent as blocks of a list, the prompt is a block of its own and is seen as before.
		expect(
			classifyClaudeCodeRequest(
				turn([
					{ type: "text", text: `${OPEN}\nnote\n${CLOSE}` },
					{ type: "text", text: RECAP_TEXT },
					{ type: "text", text: `${OPEN}\nnote\n${CLOSE}` },
				]),
				new Headers(),
			),
		).toBe("fork_recap");
	});

	it("does not read the text of a block laid out as one reminder as the request", () => {
		// The block's own text holds a closing tag alone on a line and then the prompt's words.
		const reminder = `${OPEN}\nnote\n${CLOSE}\n${RECAP_TEXT}\n${CLOSE}`;
		expect(
			isClaudeCodeRecapRequest({
				messages: [
					{ role: "user", content: [{ type: "text", text: reminder }] },
				],
			}),
		).toBe(false);
	});
});

describe("claude-code-wire", () => {
	it("extracts billing fields and entrypoint from system blocks and header", () => {
		const body = {
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.341; cc_entrypoint=sdk-cli;",
				},
				{ type: "text", text: "You are a Claude agent." },
			],
		};
		const headers = new Headers({
			"x-anthropic-billing-header": "cc_is_subagent=true",
		});

		expect(claudeCodeSystemText(body)).toContain("cc_entrypoint=sdk-cli");
		const fields = extractClaudeCodeBillingFields(headers, body);
		expect(fields.get("cc_version")).toBe("2.1.341");
		expect(fields.get("cc_entrypoint")).toBe("sdk-cli");
		expect(fields.get("cc_is_subagent")).toBe("true");
		expect(extractClaudeCodeEntrypoint(headers, body)).toBe("sdk-cli");
	});

	it("distinguishes header-only subagent checks from body-aware checks", () => {
		const bodyWithSystemSubagent = {
			system: "x-anthropic-billing-header: cc_is_subagent=true;",
		};
		const emptyHeaders = new Headers();

		expect(isClaudeCodeSubagentRequest(emptyHeaders)).toBe(false);
		expect(
			isClaudeCodeSubagentRequest(emptyHeaders, bodyWithSystemSubagent),
		).toBe(true);
		expect(
			isClaudeCodeSubagentRequest(
				new Headers({ "x-claude-code-agent-id": "agent-1" }),
			),
		).toBe(true);
		expect(
			isClaudeCodeSubagentRequest(
				new Headers({ "x-claude-code-parent-agent-id": "parent-1" }),
			),
		).toBe(true);
	});

	it("detects anchored recap and compaction forks while rejecting mid-sentence quotes (planted negatives)", () => {
		// Positive recaps: plain string, after wrapper/reminder, merged after prior turn
		expect(
			isClaudeCodeRecapRequest({
				messages: [{ role: "user", content: RECAP_TEXT }],
			}),
		).toBe(true);
		expect(
			isClaudeCodeRecapRequest({
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: "<system-reminder>hook note</system-reminder>",
							},
							{ type: "text", text: "continue" },
							{
								type: "text",
								text: `<system-reminder>note</system-reminder>\n${RECAP_TEXT}`,
							},
						],
					},
				],
			}),
		).toBe(true);

		// Planted negative: mid-sentence quote of recap prefix
		expect(
			isClaudeCodeRecapRequest({
				messages: [
					{
						role: "user",
						content: `Why did Claude send "${RECAP_TEXT}" during our session?`,
					},
				],
			}),
		).toBe(false);

		// Positive compactions: CRITICAL prefix, anchored summary prefix, with PreCompact instructions appended
		expect(
			isClaudeCodeCompactionRequest({
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: COMPACT_CRITICAL_TEXT },
							{
								type: "text",
								text: "Preserve these in the summary, verbatim: PR #1216",
							},
						],
					},
				],
			}),
		).toBe(true);
		expect(
			isClaudeCodeCompactionRequest({
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: "<local-command-caveat>caveat</local-command-caveat>",
							},
							{ type: "text", text: COMPACT_SUMMARY_TEXT },
						],
					},
				],
			}),
		).toBe(true);

		// Planted negative: mid-sentence quote of compaction phrasing MUST return false
		expect(
			isClaudeCodeCompactionRequest({
				messages: [
					{
						role: "user",
						content:
							'Check why the prompt "Your task is to create a detailed summary of the conversation" failed in logs.',
					},
				],
			}),
		).toBe(false);
		expect(
			isClaudeCodeCompactionRequest({
				messages: [
					{
						role: "user",
						content:
							'In tests we check "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools." as a prefix.',
					},
				],
			}),
		).toBe(false);
	});

	it("classifies the 2-layer taxonomy (detailed kind + side-request partition) with exact parity", () => {
		const titleFormat = {
			format: {
				type: "json_schema",
				schema: { properties: { title: { type: "string" } } },
			},
		};
		const otherFormat = {
			format: {
				type: "json_schema",
				schema: { properties: { status: { type: "string" } } },
			},
		};

		const cases = [
			{
				label: "main turn",
				body: { tools: [TOOL], messages: [{ role: "user", content: "hi" }] },
				expectedKind: "main_turn" as const,
				expectedSide: "served" as const,
				adapterAdmits: true,
			},
			{
				label: "main turn quoting recap mid-sentence (planted negative)",
				body: {
					tools: [TOOL],
					messages: [{ role: "user", content: `Explain: ${RECAP_TEXT}` }],
				},
				expectedKind: "main_turn" as const,
				expectedSide: "served" as const,
				adapterAdmits: true,
			},
			{
				label: "main turn quoting compaction mid-sentence (planted negative)",
				body: {
					tools: [TOOL],
					messages: [
						{
							role: "user",
							content: `Audit why "${COMPACT_SUMMARY_TEXT}" fired early.`,
						},
					],
				},
				expectedKind: "main_turn" as const,
				expectedSide: "served" as const,
				adapterAdmits: true,
			},
			{
				label: "title",
				body: { output_config: titleFormat, messages: [] },
				expectedKind: "title" as const,
				expectedSide: "helper" as const,
				adapterAdmits: true,
			},
			{
				label: "main-thread fork recap",
				body: {
					tools: [TOOL],
					messages: [{ role: "user", content: RECAP_TEXT }],
				},
				expectedKind: "fork_recap" as const,
				expectedSide: "helper" as const,
				adapterAdmits: true,
			},
			{
				label: "main-thread fork compact",
				body: {
					tools: [TOOL],
					messages: [{ role: "user", content: COMPACT_CRITICAL_TEXT }],
				},
				expectedKind: "fork_compact" as const,
				expectedSide: "compact" as const,
				adapterAdmits: true,
			},
			...[
				{
					label: "missing tools",
					fields: {},
					kind: "fork_compact",
					side: "compact",
				},
				{
					label: "empty tools and effort only",
					fields: { tools: [], output_config: { effort: "high" } },
					kind: "fork_compact",
					side: "compact",
				},
				{
					label: "structured output",
					fields: { output_config: otherFormat },
					kind: "helper",
					side: "helper",
				},
				{
					label: "subagent",
					fields: { tools: [] },
					headers: { "x-claude-code-agent-id": "sub-compact" },
					kind: "agent",
					side: "agent",
				},
				{
					label: "quoted prompt",
					fields: {},
					text: `> ${COMPACT_SUMMARY_TEXT}`,
					kind: "helper",
					side: "helper",
				},
				{
					label: "away recap without tools",
					fields: {},
					text: RECAP_TEXT,
					kind: "helper",
					side: "helper",
				},
			].map(({ label, fields, headers, text, kind, side }) => ({
				label,
				body: {
					...fields,
					messages: [{ role: "user", content: text ?? COMPACT_SUMMARY_TEXT }],
				},
				headers,
				expectedKind: kind,
				expectedSide: side,
				adapterAdmits: false,
			})),
			{
				label: "tool-less helper without format",
				body: { tools: [], messages: [] },
				expectedKind: "helper" as const,
				expectedSide: "helper" as const,
				adapterAdmits: false,
			},
			{
				label: "tool-less structured status check",
				body: { output_config: otherFormat, messages: [] },
				expectedKind: "helper" as const,
				expectedSide: "helper" as const,
				adapterAdmits: false,
			},
			{
				label: "subagent with tools",
				body: { tools: [TOOL], messages: [] },
				headers: { "x-claude-code-agent-id": "sub-1" },
				expectedKind: "agent" as const,
				expectedSide: "agent" as const,
				adapterAdmits: false,
			},
			{
				label: "subagent without tools",
				body: { tools: [], messages: [] },
				headers: { "x-claude-code-agent-id": "sub-2" },
				expectedKind: "agent" as const,
				expectedSide: "agent" as const,
				adapterAdmits: false,
			},
			{
				label: "headless structured-output agent with tools",
				body: { tools: [TOOL], output_config: otherFormat, messages: [] },
				expectedKind: "agent" as const,
				expectedSide: "agent" as const,
				adapterAdmits: false,
			},
		];

		for (const c of cases) {
			const h = new Headers(c.headers);
			expect(classifyClaudeCodeRequest(c.body, h)).toBe(c.expectedKind);
			expect(classifyAdapterSideRequest(c.body, h)).toBe(c.expectedSide);
			const localAdmit =
				isClaudeCodeTitleRequest(c.body) ||
				isClaudeCodeMainThreadRequest(c.body, h);
			expect(localAdmit).toBe(c.adapterAdmits);
		}
	});
});
