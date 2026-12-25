import { IdempotencyService } from "../../core/security/IdempotencyService";
import { eq } from "drizzle-orm";
import { settings } from "../../core/database/schema/settings";
import { ReadBatch } from "../../core/database/ReadBatch";
import { settingsDefaults } from "./defaults";
import { TypeBoxValidator } from "elysia";
import { settingsModel } from "./model";
import { KeyGenerator } from "../../core/security/KeyGenerator";
import { HttpError } from "../../core/http/HttpError";
import { parseWebhookPrivateDestinations } from "../webhooks/WebhookTransport";
import type { Database } from "../../core/database/Database";
import type { ClientIpResolver } from "../../core/http/ClientIpResolver";
import type { AuditService } from "../audits/AuditService";
import type { $Transaction } from "../../types/database";
import type { $Settings, $SettingsChanges } from "../../types/settings";
import type { $Principal } from "../../types/auth";
import type { $RequestContext } from "../../types/http";

const storedSettings = new TypeBoxValidator(settingsModel.value);

function validateExactOrigins(origins: readonly string[], field: string) {
	for (const origin of origins) {
		try {
			const parsed = new URL(origin);
			if (
				!["http:", "https:"].includes(parsed.protocol) ||
				parsed.origin !== origin ||
				parsed.username ||
				parsed.password
			)
				throw new Error("origin");
		} catch {
			throw new HttpError("INVALID_REQUEST", {
				[field]:
					"Origins must be exact HTTP(S) origins without paths or credentials",
			});
		}
	}
}

export class SettingsService {
	private readonly reads = new ReadBatch<null, $Settings>(
		async (keys, deadline) => {
			// PostgreSQL runs both commands in one implicit transaction. The read
			// gets a fresh snapshot after any wait for a policy change to commit.
			const [, rows] = await this.database.read(
				(connection) =>
					connection<
						[unknown, Pick<typeof settings.$inferSelect, "version" | "value">[]]
					>`
				select pg_advisory_xact_lock_shared(6284, 1);
				select version, value from settings where id = 1`.simple(),
				deadline,
			);
			const value = this.decode(rows[0]);
			return keys.map(() => structuredClone(value));
		},
	);
	constructor(
		private readonly database: Database,
		private readonly audit: AuditService,
		private readonly ip: ClientIpResolver,
	) { }
	async read(tx?: $Transaction, deadlineAt?: number): Promise<$Settings> {
		if (!tx) return this.reads.get(null, deadlineAt);
		const [row] = await tx.select().from(settings).where(eq(settings.id, 1));
		return this.decode(row);
	}
	decode(
		row:
			| Pick<typeof settings.$inferSelect, "version" | "value">
			| null
			| undefined,
	): $Settings {
		if (row && (row.version !== 1 || !storedSettings.Check(row.value)))
			throw new Error(
				"Stored settings schema is invalid; restore or repair explicitly",
			);
		return row?.value ?? structuredClone(settingsDefaults);
	}
	async update(
		changes: $SettingsChanges,
		principal: $Principal,
		context: $RequestContext & { idempotencyKey?: string },
		reason?: string,
	) {
		if (principal.kind !== "root") throw new HttpError("FORBIDDEN");
		if (changes.globalKeyFormat) {
			try {
				new KeyGenerator().validate(changes.globalKeyFormat);
			} catch {
				throw new HttpError("INVALID_REQUEST", {
					globalKeyFormat: "Invalid key format or insufficient entropy",
				});
			}
		}
		if (changes.globalDeniedIps) this.ip.validateRules(changes.globalDeniedIps);
		for (const origin of changes.corsOrigins ?? []) {
			if (origin === "*") continue;
			try {
				const parsed = new URL(origin);
				if (
					!["http:", "https:"].includes(parsed.protocol) ||
					parsed.origin !== origin
				)
					throw new Error("origin");
			} catch {
				throw new HttpError("INVALID_REQUEST", {
					corsOrigins: "Origins must be exact HTTP(S) origins or *",
				});
			}
		}
		if (changes.streamOrigins)
			validateExactOrigins(changes.streamOrigins, "streamOrigins");
		if (changes.webhookAllowedOrigins)
			validateExactOrigins(
				changes.webhookAllowedOrigins,
				"webhookAllowedOrigins",
			);
		let normalizedChanges: $SettingsChanges = changes;
		if (changes.webhookPrivateDestinations !== undefined) {
			try {
				normalizedChanges = {
					...changes,
					webhookPrivateDestinations: parseWebhookPrivateDestinations(
						changes.webhookPrivateDestinations,
					),
				};
			} catch {
				throw new HttpError("INVALID_REQUEST", {
					webhookPrivateDestinations:
						"Private destinations must contain unique HTTP(S) origins and valid CIDRs",
				});
			}
		}
		return new IdempotencyService(this.database, this).admin(
			{ ...context, principal },
			"settings.update",
			{ changes, reason },
			async (tx) => {
				const before = await this.read(tx);
				const after = { ...before, ...normalizedChanges };
				if (
					after.webhookAllowedOrigins.some(
						(origin) =>
							origin.startsWith("http:") &&
							!after.webhookPrivateDestinations.some(
								(rule) => rule.origin === origin,
							),
					)
				)
					throw new HttpError("INVALID_REQUEST", {
						webhookAllowedOrigins:
							"HTTP origins require an explicit private-destination rule",
					});
				const diff = this.audit.changes(before, after);
				if (diff.changed) {
					await tx
						.insert(settings)
						.values({ id: 1, value: after })
						.onConflictDoUpdate({ target: settings.id, set: { value: after } });
					await this.audit.record(tx, {
						...context,
						actor: principal,
						action: "settings.updated",
						targetType: "settings",
						reason,
						before: diff.before,
						after: diff.after,
					});
				}
				return { data: after };
			},
			{ topology: "write" },
		);
	}
}
