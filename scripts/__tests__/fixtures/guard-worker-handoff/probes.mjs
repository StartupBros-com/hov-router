import http from "node:http";

const targets = JSON.parse(process.argv[2]);
const events = [];
const pending = new Set();
let sequence = 0;
function probe(listener, address) {
	const record = {
		listener,
		path: `/probe/${listener}/${++sequence}`,
		at: Date.now(),
		accepted: false,
	};
	events.push(record);
	const req = http.get(
		{ ...address, path: record.path, agent: false },
		(res) => {
			record.firstResponse = Date.now();
			record.status = res.statusCode;
			res.resume();
			res.on("end", () => {
				record.end = Date.now();
				record.completed = true;
			});
			res.on("error", (error) => {
				record.cut = Date.now();
				record.error = String(error);
			});
		},
	);
	pending.add(req);
	req.on("socket", (socket) =>
		socket.once("connect", () => {
			record.accept = Date.now();
			record.accepted = true;
		}),
	);
	req.on("error", (error) => {
		record.error = String(error);
		record.refused = Date.now();
	});
	req.on("close", () => pending.delete(req));
	req.setTimeout(10000, () => req.destroy(new Error("probe watchdog")));
}
const sample = () => {
	for (const [listener, address] of Object.entries(targets))
		probe(listener, address);
};
sample();
const timer = setInterval(sample, 200);
process.send({ ready: true });
process.on("message", async () => {
	clearInterval(timer);
	while (pending.size) await new Promise((resolve) => setTimeout(resolve, 10));
	process.send({ events });
	process.disconnect();
});
process.on("disconnect", () => {
	clearInterval(timer);
	for (const req of pending) req.destroy();
});
