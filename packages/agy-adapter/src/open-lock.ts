/**
 * One agy start or session open at a time across the pool. Hermes saw two near-simultaneous cold opens hang the
 * second session/new for 60 s and open a Google sign-in page (hermes-antigravity-acp #177, 1b07928), so starts,
 * session/new and session/resume wait for each other; prompts never hold the lock. Waiters go in arrival order.
 */
export class OpenLock {
	private tail: Promise<void> = Promise.resolve();

	/** Resolves to the release function, or to null when another open still held the lock after waitMs. */
	acquire(waitMs: number): Promise<(() => void) | null> {
		let release = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		const prev = this.tail;
		this.tail = prev.then(() => held);
		return new Promise((resolve) => {
			const t = setTimeout(() => {
				// Give the place up: whoever queued behind this waiter goes once the current holder is done.
				prev.then(release);
				resolve(null);
			}, waitMs);
			prev.then(() => {
				clearTimeout(t);
				resolve(release);
			});
		});
	}
}
