import { reauthInstruction } from "@hov-router/core/reauth-instructions";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, RefreshCw, XCircle } from "lucide-react";
import { getAccountTokenHealthQueryOptions } from "../hooks/queries";
import { APIErrorBoundary } from "./ErrorBoundary";

interface OAuthTokenStatusProps {
	accountName: string;
	hasRefreshToken: boolean;
	/** Picks the re-login path the tooltip names. */
	provider?: string;
	/**
	 * Pre-fetched token health from the parent fleet query (GET /api/token-health).
	 * When supplied, suppresses the per-account useQuery so the accounts list
	 * avoids N+1 HTTP calls.
	 */
	tokenHealth?: { status: TokenStatus; message: string };
}

export type TokenStatus =
	| "healthy"
	| "warning"
	| "critical"
	| "expired"
	| "no-refresh-token"
	| "loading"
	| "error"
	| "unknown"
	| "expiry-unknown";

export function OAuthTokenStatus({
	accountName,
	hasRefreshToken,
	provider,
	tokenHealth,
}: OAuthTokenStatusProps) {
	// A shared query rather than a one-shot fetch: it re-checks whenever the
	// accounts data is invalidated, so a re-login clears the mark (#866).
	// Skipped when the parent already fetched fleet token health in one request.
	const { data } = useQuery({
		...getAccountTokenHealthQueryOptions(accountName),
		enabled: hasRefreshToken && tokenHealth === undefined,
	});
	const resolved = tokenHealth ?? data;
	const status: TokenStatus = !hasRefreshToken
		? "no-refresh-token"
		: (resolved?.status ?? "loading");
	const message = resolved?.message ?? "Loading...";

	return (
		<OAuthTokenStatusView
			status={status}
			message={message}
			accountName={accountName}
			hasRefreshToken={hasRefreshToken}
			provider={provider}
		/>
	);
}

export function OAuthTokenStatusView({
	status,
	message,
	accountName,
	hasRefreshToken,
	provider,
}: OAuthTokenStatusProps & { status: TokenStatus; message: string }) {
	// Non-OAuth accounts have no token to report; a healthy or still-loading
	// token is not a problem, so the row stays quiet.
	if (!hasRefreshToken || status === "healthy" || status === "loading")
		return null;

	// Show loading during fallback attempt
	if (status === "error") {
		return (
			<span
				className="inline-flex items-center ml-2"
				title="OAuth refresh token status unknown - checking..."
			>
				<RefreshCw
					className="h-4 w-4 text-muted-foreground animate-spin"
					aria-hidden="true"
				/>
				<span className="sr-only">Checking OAuth token status</span>
			</span>
		);
	}

	const getIcon = () => {
		switch (status) {
			case "warning":
				return <AlertTriangle className="h-4 w-4 text-(--warning)" />;
			case "critical":
			case "expired":
				return <XCircle className="h-4 w-4 text-(--danger)" />;
			default:
				return <AlertTriangle className="h-4 w-4 text-muted-foreground" />;
		}
	};

	const getTooltip = () => {
		switch (status) {
			case "warning":
				return `OAuth token expiring soon - ${message}`;
			case "critical":
			case "expired":
				return `OAuth token expired - ${message} - To re-authenticate, ${reauthInstruction(provider ?? "", accountName, { hasRefreshToken, audience: "dashboard" })}`;
			case "expiry-unknown":
				return message;
			default:
				return "OAuth token status unknown";
		}
	};

	return (
		<span className="inline-flex items-center ml-2" title={getTooltip()}>
			<span aria-hidden="true" className="inline-flex items-center">
				{getIcon()}
			</span>
			<span className="sr-only">{getTooltip()}</span>
		</span>
	);
}

export function OAuthTokenStatusWithBoundary(props: OAuthTokenStatusProps) {
	return (
		<APIErrorBoundary>
			<OAuthTokenStatus {...props} />
		</APIErrorBoundary>
	);
}
