import assert from "node:assert/strict";

// Shared by the transport feasibility proof and the managed deployment proof.
export function evaluate(trace, stream) {
	assert(trace.length >= 2, "inconclusive trace");
	assert(
		trace.every((p) => Number.isFinite(p.at)),
		"inconclusive timestamps",
	);
	for (let i = 1; i < trace.length; i++)
		assert(
			trace[i].at >= trace[i - 1].at && trace[i].at - trace[i - 1].at <= 10000,
			"inconclusive sampling gap",
		);
	const ok = trace.filter((p) => p.accepted);
	assert(ok.length >= 2, "refusal bound");
	assert(
		ok.every((p) => Number.isFinite(p.accept) && p.accept >= p.at),
		"inconclusive connect timestamps",
	);
	assert(
		trace[0].accepted && trace.at(-1).accepted,
		"inconclusive successful bracketing",
	);
	for (let i = 1; i < ok.length; i++)
		assert(
			ok[i].accept >= ok[i - 1].accept &&
				ok[i].accept - ok[i - 1].accept <= 10000,
			"refusal bound",
		);
	assert(
		[stream.bResponse, stream.end, stream.afterB].every(Number.isFinite) &&
			stream.bResponse < stream.end &&
			stream.afterB > stream.bResponse,
		"response overlap",
	);
}
