/** An error that maps to an Anthropic-shaped JSON error response. */
export class HttpError extends Error {
	constructor(
		readonly status: number,
		readonly etype: string,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "HttpError";
	}
}

export function jsonError(
	status: number,
	etype: string,
	message: string,
): Response {
	return Response.json(
		{ type: "error", error: { type: etype, message } },
		{ status },
	);
}

/** Thrown at startup when a precondition is not met. The CLI exits 78 on it. */
export class PreconditionError extends Error {
	override name = "PreconditionError";
}
