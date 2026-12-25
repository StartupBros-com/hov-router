import { createPublicKey, type KeyObject, verify } from "node:crypto";

const MAX_BYTES = 64 * 1024;
const SIGNED_PREFIX = Buffer.from("hov-router/reset-advisories/v1\n");
const INTERVAL = 300_000;

type Fetch = (
	url: string,
	init: RequestInit & { signal: AbortSignal },
) => Promise<Response>;

function decode(value: unknown) {
	if (typeof value !== "string" || !value)
		throw new Error("Missing base64url value");
	const bytes = Buffer.from(value, "base64url");
	if (bytes.toString("base64url") !== value)
		throw new Error("Invalid base64url");
	return bytes;
}

async function verifiedBody(response: Response, key: KeyObject) {
	if (!response.body) throw new Error("Missing bulletin");
	const bytes = Buffer.alloc(MAX_BYTES);
	let length = 0;
	for await (const chunk of response.body) {
		if (chunk.length > bytes.length - length)
			throw new Error("Bulletin too large");
		bytes.set(chunk, length);
		length += chunk.length;
	}
	const envelope = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
	);
	if (Object.keys(envelope).length !== 2) throw new Error("Invalid envelope");
	const signature = decode(envelope.signature);
	const payload = decode(envelope.payload);
	if (
		signature.length !== 64 ||
		!verify(null, Buffer.concat([SIGNED_PREFIX, payload]), key, signature)
	)
		throw new Error("Invalid signature");
	return payload;
}

export class SignedResetSource {
	readonly stateKey: string;
	private readonly url: string;
	private readonly key: KeyObject;
	private retryAt = 0;
	private failures = 0;
	private active?: AbortController;

	constructor(
		config: { url: string; publicKey: string },
		private readonly request: Fetch = fetch,
	) {
		const url = new URL(config.url);
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.href.includes("?") ||
			url.href.includes("#")
		)
			throw new Error("Invalid reset publisher URL");
		const der = decode(config.publicKey);
		this.key = createPublicKey({ key: der, format: "der", type: "spki" });
		if (
			this.key.asymmetricKeyType !== "ed25519" ||
			!this.key.export({ type: "spki", format: "der" }).equals(der)
		)
			throw new Error("Expected an Ed25519 public key");
		this.url = url.href;
		this.stateKey = `signed:${this.url}\n${config.publicKey}`;
	}

	abort() {
		this.active?.abort();
	}

	nextPollMs(now: number) {
		const delay = INTERVAL * 2 ** Math.min(4, this.failures);
		return Math.max(
			this.retryAt - now,
			Math.round(delay * (0.9 + Math.random() * 0.2)),
		);
	}

	recordResult(accepted: boolean) {
		this.failures = accepted ? 0 : this.failures + 1;
	}

	async read(now: () => number) {
		const controller = new AbortController();
		this.active = controller;
		const timer = setTimeout(() => controller.abort(), 5000);
		try {
			const response = await this.request(this.url, {
				method: "GET",
				credentials: "omit",
				redirect: "error",
				signal: controller.signal,
				headers: { Accept: "application/json" },
			});
			if (response.status !== 200 || response.redirected) {
				const delay = response.headers.get("retry-after");
				if (delay && (response.status === 429 || response.status === 503)) {
					const at = /^\d+$/.test(delay)
						? now() + Number(delay) * 1000
						: Date.parse(delay);
					if (Number.isFinite(at)) this.retryAt = at;
				}
				await response.body?.cancel();
				throw new Error("Could not read reset bulletin");
			}
			const bytes = await verifiedBody(response, this.key);
			controller.signal.throwIfAborted();
			this.retryAt = 0;
			return bytes;
		} finally {
			clearTimeout(timer);
			this.active = undefined;
		}
	}
}
