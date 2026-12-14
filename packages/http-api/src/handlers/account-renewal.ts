import {
	formatCalendarDate,
	parseCalendarDate,
	parseRenewalInterval,
	RENEWAL_INTERVALS,
} from "@hov-router/core";
import type { DatabaseOperations } from "@hov-router/database";
import {
	BadRequest,
	errorResponse,
	jsonResponse,
	NotFound,
} from "@hov-router/http-common";
import { Logger } from "@hov-router/logger";

const log = new Logger("AccountRenewalHandler");

/**
 * POST /api/accounts/:id/renewal
 *   { date: "YYYY-MM-DD" | null, interval?: "monthly" | "yearly" }
 *
 * Sets the account's renewal date by hand (#1274): any past or future date on
 * which the subscription renews, read as repeating every interval. `null`
 * clears the date and its interval. An absent interval keeps the stored one
 * (monthly when none is stored). Display-only: routing never reads it, and
 * every refusal writes nothing.
 */
export function createAccountRenewalHandler(dbOps: DatabaseOperations) {
	return async (req: Request, accountId: string): Promise<Response> => {
		try {
			let body: unknown;
			try {
				body = await req.json();
			} catch {
				return errorResponse(BadRequest("Request body must be valid JSON"));
			}
			if (!body || typeof body !== "object" || Array.isArray(body))
				return errorResponse(BadRequest("Request body must be a JSON object"));
			const { date, interval } = body as { date?: unknown; interval?: unknown };
			if (date === undefined)
				return errorResponse(
					BadRequest("date is required: YYYY-MM-DD, or null to clear it"),
				);
			const parsedDate = date === null ? null : parseCalendarDate(date);
			if (date !== null && parsedDate === null)
				return errorResponse(
					BadRequest("date must be a real calendar date written YYYY-MM-DD"),
				);
			const parsedInterval =
				interval === undefined ? undefined : parseRenewalInterval(interval);
			if (parsedInterval === null)
				return errorResponse(
					BadRequest(
						`interval must be one of: ${RENEWAL_INTERVALS.join(", ")}`,
					),
				);

			const account = await dbOps.getAccount(accountId);
			if (!account) return errorResponse(NotFound("Account not found"));

			const renewalDate = parsedDate ? formatCalendarDate(parsedDate) : null;
			const renewalInterval =
				renewalDate === null
					? null
					: (parsedInterval ??
						parseRenewalInterval(account.renewal_interval) ??
						"monthly");
			await dbOps.setAccountRenewal(account.id, renewalDate, renewalInterval);
			log.info(
				renewalDate
					? `Set renewal date for ${account.name}: ${renewalDate} (${renewalInterval})`
					: `Cleared renewal date for ${account.name}`,
			);
			return jsonResponse({
				success: true,
				renewalDate,
				renewalInterval,
			});
		} catch (error) {
			log.error("Account renewal update error:", error);
			return errorResponse(
				error instanceof Error
					? error
					: new Error("Failed to update renewal date"),
			);
		}
	};
}
