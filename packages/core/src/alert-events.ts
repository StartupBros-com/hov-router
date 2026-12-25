import { EventEmitter } from "node:events";

export type AlertEvt = {
	type: "incident";
	action:
		| "opened"
		| "updated"
		| "resolved"
		| "acknowledged"
		| "snoozed"
		| "config";
	payload?: import("@hov-router/types").Incident;
};

class AlertEventBus extends EventEmitter {}
export const alertEvents = new AlertEventBus();

alertEvents.setMaxListeners(200);
