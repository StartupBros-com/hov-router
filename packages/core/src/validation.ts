import { ValidationError } from "./errors";

/**
 * Validates and sanitizes a string input.
 *
 * Overload: when `options.required` is the literal `true`, the function
 * either returns a `string` or throws `ValidationError` — it never returns
 * `undefined` in that branch — so callers don't need a non-null assertion.
 */
export function validateString(
	value: unknown,
	field: string,
	options: {
		required: true;
		minLength?: number;
		maxLength?: number;
		pattern?: RegExp;
		patternErrorMessage?: string;
		allowedValues?: readonly string[];
		transform?: (value: string) => string;
	},
): string;
export function validateString(
	value: unknown,
	field: string,
	options?: {
		required?: boolean;
		minLength?: number;
		maxLength?: number;
		pattern?: RegExp;
		patternErrorMessage?: string;
		allowedValues?: readonly string[];
		transform?: (value: string) => string;
	},
): string | undefined;
export function validateString(
	value: unknown,
	field: string,
	options: {
		required?: boolean;
		minLength?: number;
		maxLength?: number;
		pattern?: RegExp;
		patternErrorMessage?: string;
		allowedValues?: readonly string[];
		transform?: (value: string) => string;
	} = {},
): string | undefined {
	if (value === undefined || value === null) {
		if (options.required) {
			throw new ValidationError(`${field} is required`, field);
		}
		return undefined;
	}

	if (typeof value !== "string") {
		throw new ValidationError(`${field} must be a string`, field, value);
	}

	const sanitized = options.transform ? options.transform(value) : value;

	if (options.minLength !== undefined && sanitized.length < options.minLength) {
		throw new ValidationError(
			`${field} must be at least ${options.minLength} characters long`,
			field,
			value,
		);
	}

	if (options.maxLength !== undefined && sanitized.length > options.maxLength) {
		throw new ValidationError(
			`${field} must be at most ${options.maxLength} characters long`,
			field,
			value,
		);
	}

	if (options.pattern && !options.pattern.test(sanitized)) {
		const errorMessage = options.patternErrorMessage
			? `${field} ${options.patternErrorMessage}`
			: `${field} has an invalid format`;
		throw new ValidationError(errorMessage, field, value);
	}

	if (options.allowedValues && !options.allowedValues.includes(sanitized)) {
		throw new ValidationError(
			`${field} must be one of: ${options.allowedValues.join(", ")}`,
			field,
			value,
		);
	}

	return sanitized;
}

/**
 * Validates and sanitizes a number input
 */
export function validateNumber(
	value: unknown,
	field: string,
	options: {
		required?: boolean;
		min?: number;
		max?: number;
		integer?: boolean;
		allowedValues?: readonly number[];
	} = {},
): number | undefined {
	if (value === undefined || value === null) {
		if (options.required) {
			throw new ValidationError(`${field} is required`, field);
		}
		return undefined;
	}

	let num: number;
	if (typeof value === "string") {
		num = Number(value);
		if (Number.isNaN(num)) {
			throw new ValidationError(
				`${field} must be a valid number`,
				field,
				value,
			);
		}
	} else if (typeof value === "number") {
		num = value;
	} else {
		throw new ValidationError(`${field} must be a number`, field, value);
	}

	if (options.integer && !Number.isInteger(num)) {
		throw new ValidationError(`${field} must be an integer`, field, value);
	}

	if (options.min !== undefined && num < options.min) {
		throw new ValidationError(
			`${field} must be at least ${options.min}`,
			field,
			value,
		);
	}

	if (options.max !== undefined && num > options.max) {
		throw new ValidationError(
			`${field} must be at most ${options.max}`,
			field,
			value,
		);
	}

	if (options.allowedValues && !options.allowedValues.includes(num)) {
		throw new ValidationError(
			`${field} must be one of: ${options.allowedValues.join(", ")}`,
			field,
			value,
		);
	}

	return num;
}

/**
 * Validates and sanitizes a boolean input
 */
export function validateBoolean(
	value: unknown,
	field: string,
	options: { required?: boolean } = {},
): boolean | undefined {
	if (value === undefined || value === null) {
		if (options.required) {
			throw new ValidationError(`${field} is required`, field);
		}
		return undefined;
	}

	if (typeof value === "boolean") {
		return value;
	}

	if (typeof value === "string") {
		const lower = value.toLowerCase();
		if (lower === "true" || lower === "1" || lower === "yes") {
			return true;
		}
		if (lower === "false" || lower === "0" || lower === "no") {
			return false;
		}
	}

	if (typeof value === "number") {
		return value !== 0;
	}

	throw new ValidationError(`${field} must be a boolean`, field, value);
}

/**
 * Common string sanitizers
 */
export const sanitizers = {
	trim: (value: string) => value.trim(),
	lowercase: (value: string) => value.toLowerCase(),
	uppercase: (value: string) => value.toUpperCase(),
	removeWhitespace: (value: string) => value.replace(/\s+/g, ""),
	alphanumeric: (value: string) => value.replace(/[^a-zA-Z0-9]/g, ""),
	alphanumericWithSpaces: (value: string) =>
		value.replace(/[^a-zA-Z0-9\s]/g, ""),
	email: (value: string) => value.trim().toLowerCase(),
	url: (value: string) => {
		try {
			const parsed = new URL(value);
			return parsed.toString();
		} catch {
			throw new ValidationError("Invalid URL format", "url", value);
		}
	},
};

/**
 * Common validation patterns
 */
export const patterns = {
	email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
	uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
	alphanumeric: /^[a-zA-Z0-9]+$/,
	alphanumericWithSpaces: /^[a-zA-Z0-9\s]+$/,
	// Account name: alphanumeric with spaces, hyphens, and underscores
	// Spaces are allowed for better UX - CLI command suggestions will quote names properly
	accountName: /^[a-zA-Z0-9\s\-_.]+$/,
	// Path pattern for API endpoints
	apiPath: /^\/v1\/[a-zA-Z0-9\-_/]*$/,
	url: /^https?:\/\/.+$/i,
};

/**
 * Validate and sanitize a URL endpoint
 */
export function validateEndpointUrl(url: unknown, field = "endpoint"): string {
	const urlStr = validateString(url, field, {
		required: true,
		pattern: patterns.url,
		transform: (value) => value.trim().replace(/\/$/, ""), // Remove trailing slash
	});

	if (!urlStr) {
		throw new ValidationError(`${field} is required`, field);
	}

	try {
		const parsed = new URL(urlStr);

		if (!["http:", "https:"].includes(parsed.protocol)) {
			throw new ValidationError(
				`${field} protocol must be http or https`,
				field,
				url,
			);
		}

		if (!parsed.hostname) {
			throw new ValidationError(
				`${field} must have a valid hostname`,
				field,
				url,
			);
		}

		return urlStr;
	} catch (error) {
		if (error instanceof ValidationError) {
			throw error;
		}
		// biome-ignore lint/nursery/useErrorCause: This custom constructor forwards the explicit cause option below; Biome only recognizes the built-in Error argument position.
		throw new ValidationError(
			`${field} has invalid URL format: ${error instanceof Error ? error.message : String(error)}`,
			field,
			url,
			{ cause: error },
		);
	}
}

export const VERTEX_REGION_PATTERN = /^(global|[a-z]+-[a-z]+\d+)$/;
export const VERTEX_PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
export const VERTEX_MODEL_PATTERN = /^[A-Za-z0-9._@-]+$/;

/**
 * Validate a Google Cloud Vertex AI region ("global" or regional identifier
 * such as "us-east5", "us-central1", "europe-west1").
 */
export function validateVertexRegion(
	region: unknown,
	field = "region",
): string {
	const value = validateString(region, field, {
		required: true,
		minLength: 1,
		maxLength: 64,
		transform: sanitizers.trim,
	});
	if (!value || !VERTEX_REGION_PATTERN.test(value)) {
		throw new ValidationError(
			`${field} must be 'global' or a valid Google Cloud region (e.g. 'us-east5')`,
			field,
			region,
		);
	}
	return value;
}

/**
 * Validate a Google Cloud Project ID (6-30 lowercase letters, digits, or
 * hyphens, starting with a letter and ending with a letter or digit).
 */
export function validateVertexProjectId(
	projectId: unknown,
	field = "projectId",
): string {
	const value = validateString(projectId, field, {
		required: true,
		minLength: 6,
		maxLength: 30,
		transform: sanitizers.trim,
	});
	if (!value || !VERTEX_PROJECT_ID_PATTERN.test(value)) {
		throw new ValidationError(
			`${field} must be a valid Google Cloud project ID (6-30 lowercase letters, digits, or hyphens, starting with a letter and ending with a letter or digit)`,
			field,
			projectId,
		);
	}
	return value;
}

/**
 * Validate a Vertex AI model path segment. Rejects path traversal (`..`, `/`),
 * query/fragment delimiters (`?`, `#`), and any character outside `[A-Za-z0-9._@-]`.
 */
export function validateVertexModel(model: unknown, field = "model"): string {
	if (typeof model !== "string" || model.length === 0) {
		throw new ValidationError(`${field} must be a non-empty string`, field);
	}
	if (
		model.length > 128 ||
		model.includes("..") ||
		!VERTEX_MODEL_PATTERN.test(model)
	) {
		throw new ValidationError(
			`${field} contains invalid characters for a Vertex AI model identifier`,
			field,
			model,
		);
	}
	return model;
}

/**
 * Validate API key format (basic check)
 */
export function validateApiKey(apiKey: unknown, field = "apiKey"): string {
	const key = validateString(apiKey, field, {
		required: true,
		minLength: 10,
		transform: (value) => value.trim(),
	});

	if (!key) {
		throw new ValidationError(`${field} is required`, field);
	}

	return key;
}

/**
 * Safely parse JSON with error handling and validation
 */
export function safeJsonParse<T = unknown>(json: unknown, field = "json"): T {
	if (typeof json !== "string") {
		throw new ValidationError(`${field} must be a string`, field, json);
	}

	const trimmed = json.trim();
	if (!trimmed) {
		throw new ValidationError(`${field} cannot be empty`, field, json);
	}

	try {
		return JSON.parse(trimmed) as T;
	} catch (error) {
		// biome-ignore lint/nursery/useErrorCause: This custom constructor forwards the explicit cause option below; Biome only recognizes the built-in Error argument position.
		throw new ValidationError(
			`${field} contains invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
			field,
			json,
			{ cause: error },
		);
	}
}

/** Maximum ordered candidates permitted for one logical model mapping. */
export const MAX_MODEL_MAPPING_CANDIDATES = 16;

/**
 * Validate model mappings object.
 * Values may be a single model string or an ordered array of models to try.
 */
export function validateModelMappings(
	mappings: unknown,
	field = "modelMappings",
): Record<string, string | string[]> {
	if (!mappings) {
		throw new ValidationError(`${field} cannot be null or undefined`, field);
	}

	if (typeof mappings !== "object" || Array.isArray(mappings)) {
		throw new ValidationError(`${field} must be an object`, field, mappings);
	}

	const obj = mappings as Record<string, unknown>;

	const result: Record<string, string | string[]> = {};
	for (const [key, value] of Object.entries(obj)) {
		if (!key || typeof key !== "string" || !key.trim()) {
			throw new ValidationError(
				`${field} keys must be non-empty strings`,
				field,
				mappings,
			);
		}

		if (Array.isArray(value)) {
			const arr = value as unknown[];
			if (arr.length === 0) {
				throw new ValidationError(
					`${field} value for key '${key}' must not be an empty array`,
					field,
					mappings,
				);
			}
			if (arr.length > MAX_MODEL_MAPPING_CANDIDATES) {
				throw new ValidationError(
					`${field} value for key '${key}' must contain at most ${MAX_MODEL_MAPPING_CANDIDATES} candidates`,
					`${field}.${key}`,
					arr.length,
				);
			}
			const validated: string[] = [];
			for (const item of arr) {
				if (!item || typeof item !== "string" || !item.trim()) {
					throw new ValidationError(
						`${field} array values for key '${key}' must be non-empty strings`,
						field,
						mappings,
					);
				}
				validated.push(item.trim());
			}
			result[key.trim()] = validated.length === 1 ? validated[0] : validated;
		} else {
			if (!value || typeof value !== "string" || !(value as string).trim()) {
				throw new ValidationError(
					`${field} value for key '${key}' must be a non-empty string or array`,
					field,
					mappings,
				);
			}
			result[key.trim()] = (value as string).trim();
		}
	}

	return result;
}

/**
 * Validate account priority (0-100)
 */
export function validatePriority(
	priority: unknown,
	field = "priority",
): number {
	return (
		validateNumber(priority, field, {
			min: 0,
			max: 100,
			integer: true,
		}) ?? 0
	);
}
