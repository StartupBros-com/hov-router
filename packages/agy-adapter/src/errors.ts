/** An error that maps to an Anthropic-shaped JSON error response. */
export class HttpError extends Error {
	readonly headers: Record<string, string>;
	constructor(
		readonly status: number,
		readonly etype: string,
		message: string,
		options?: ErrorOptions & { headers?: Record<string, string> },
	) {
		super(message, options);
		this.name = "HttpError";
		this.headers = options?.headers ?? {};
	}
}

export function jsonError(
	status: number,
	etype: string,
	message: string,
	headers: Record<string, string> = {},
): Response {
	return Response.json(
		{ type: "error", error: { type: etype, message } },
		{ status, headers },
	);
}

export function errorResponse(e: HttpError): Response {
	return jsonError(e.status, e.etype, e.message, e.headers);
}

/** Thrown at startup when a precondition is not met. The CLI exits 78 on it. */
export class PreconditionError extends Error {
	override name = "PreconditionError";
}
