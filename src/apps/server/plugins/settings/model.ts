import { t } from "elysia";
import { securityModel } from "../../core/security/model";

const webhookPrivateDestination = t.Object(
	{
		origin: t.String({ minLength: 1, maxLength: 2048 }),
		cidrs: t.Array(t.String({ minLength: 1, maxLength: 80 }), {
			minItems: 1,
			maxItems: 32,
			uniqueItems: true,
		}),
	},
	{ additionalProperties: false },
);

const value = t.Object(
	{
		rateLimitEnabled: t.Boolean(),
		validateRequestsPerMinute: t.Integer({ minimum: 1, maximum: 2147483647 }),
		adminRequestsPerMinute: t.Integer({ minimum: 1, maximum: 2147483647 }),
		corsOrigins: t.Array(t.String({ minLength: 1, maxLength: 2048 }), {
			maxItems: 256,
			uniqueItems: true,
		}),
		streamOrigins: t.Array(t.String({ minLength: 1, maxLength: 2048 }), {
			maxItems: 256,
			uniqueItems: true,
		}),
		globalFormatEnabled: t.Boolean(),
		globalKeyFormat: securityModel.keyFormat,
		globalDeniedIps: t.Array(t.String({ minLength: 1, maxLength: 64 }), {
			maxItems: 256,
			uniqueItems: true,
		}),
		failureThreshold: t.Integer({ minimum: 1, maximum: 10000 }),
		failureWindowSeconds: t.Integer({ minimum: 1, maximum: 86400 }),
		failureCooldownSeconds: t.Integer({ minimum: 1, maximum: 604800 }),
		idempotencyRetentionSeconds: t.Integer({ minimum: 60, maximum: 31536000 }),
		eventRetentionDays: t.Union([
			t.Integer({ minimum: 1, maximum: 3650 }),
			t.Null(),
		]),
		webhookTimeoutSeconds: t.Integer({ minimum: 1, maximum: 60 }),
		webhookHistoryDays: t.Union([
			t.Integer({ minimum: 1, maximum: 36500 }),
			t.Null(),
		]),
		webhookAllowedOrigins: t.Array(
			t.String({ minLength: 1, maxLength: 2048 }),
			{
				maxItems: 256,
				uniqueItems: true,
			},
		),
		webhookPrivateDestinations: t.Array(webhookPrivateDestination, {
			maxItems: 32,
		}),
		defaultPageLimit: t.Integer({ minimum: 1, maximum: 100 }),
	},
	{ additionalProperties: false },
);

export const settingsModel = { value, changes: t.Partial(value) };
