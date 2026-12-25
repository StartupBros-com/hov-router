export interface OAuthTokens {
	accessToken: string;
	refreshToken?: string;
	expiresAt: number;
	/** When the sign-in ends (epoch ms); Anthropic only. */
	refreshTokenExpiresAt?: number | null;
}
