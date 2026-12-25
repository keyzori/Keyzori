import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { deriveWebhookEncryptionKey } from "../../core/config/Config";
import { audits } from "../../core/database/schema/audits";
import {
	deliveries,
	deliveryAttempts,
} from "../../core/database/schema/deliveries";
import { webhooks } from "../../core/database/schema/webhooks";
import { verifyWebhook } from "../../examples/verify-webhook";
import { ActivityService } from "../../plugins/activity/ActivityService";
import { WebhookDispatcher } from "../../plugins/webhooks/WebhookDispatcher";
import { WebhookService } from "../../plugins/webhooks/WebhookService";
import { WebhookTransport } from "../../plugins/webhooks/WebhookTransport";
import { TestContext } from "../fixtures/TestContext";
import { webhookTlsFixture } from "../fixtures/WebhookTls";

describe("WebhookDispatcher & WebhookService lease state machine, staged key rotation, TLS cancellation, and owner revocation", () => {
	const context = new TestContext();
	let encryptionKey: string;
	let activity: ActivityService;
	let service: WebhookService;

	beforeAll(async () => {
		await context.start();
		encryptionKey = deriveWebhookEncryptionKey(context.master);
		activity = new ActivityService(
			context.database,
			context.auth,
			context.redis,
			[],
			20,
			{},
			undefined,
			context.settings,
		);
		service = new WebhookService(
			context.database,
			context.auth,
			context.audit,
			context.settings,
			context.idempotency,
			{ encryptionKey },
		);
	});

	afterAll(async () => {
		await context.stop();
	});

	function createDispatcher() {
		return new WebhookDispatcher(
			context.database,
			context.settings,
			undefined,
			context.auth,
			encryptionKey,
		);
	}

	async function emitLicenseCreated(groupId: string | null = null) {
		const created = await context.licenses.create(
			groupId ? { groupId } : {},
			context.operation(),
		);
		await activity.publish();
		return created.data.id;
	}

	test("handles staged secret rotation/activation, authenticates real signed payloads, and wipes secretCiphertext on terminal settlement", async () => {
		const created = await service.create(
			{
				url: "https://receiver.example/secret-webhook-path?token=sensitive",
				events: ["license.created"],
				allGroups: true,
			},
			context.operation(),
		);
		const hookId = created.data.id;
		const key1 = { id: created.data.signingKeyId, secret: created.secret };
		await service.enable({ ids: [hookId] }, context.operation());

		// Audit record must redact full URL path/query down to destinationOrigin only!
		const [creationAudit] = await context.database.orm
			.select()
			.from(audits)
			.where(
				sql`${audits.targetId} = ${hookId} and ${audits.action} = 'webhook.created'`,
			);
		expect(JSON.stringify(creationAudit)).not.toContain("secret-webhook-path");
		expect(creationAudit?.after).toMatchObject({
			destinationOrigin: "https://receiver.example",
		});

		// Emit event 1 and fail initial send (503) so delivery 1 snapshots key1 while pending.
		await emitLicenseCreated();
		const captured: { body: string; headers: Record<string, string> }[] = [];
		const sendSpy = spyOn(WebhookTransport.prototype, "send")
			.mockImplementationOnce(async (_url, body, headers) => {
				captured.push({ body, headers });
				return { status: 503, retryAfter: "0" };
			})
			.mockImplementation(async (_url, body, headers) => {
				captured.push({ body, headers });
				return { status: 204, retryAfter: null };
			});

		try {
			await createDispatcher().runOnce();

			// Stage key2 via rotateSecret -> activateSecret rejects un-staged IDs (409) and promotes exact staged ID.
			const rotated = await service.rotateSecret(
				{ ids: [hookId] },
				context.operation(),
			);
			const key2 = {
				id: rotated.data[0]!.signingKeyId,
				secret: rotated.data[0]!.secret,
			};
			await expect(
				service.activateSecret(
					{ id: hookId, signingKeyId: Bun.randomUUIDv7() },
					context.operation(),
				),
			).rejects.toMatchObject({ status: 409 });
			await service.activateSecret(
				{ id: hookId, signingKeyId: key2.id },
				context.operation(),
			);

			// Emit event 2 AFTER key2 activation, force delivery 1 due immediately, and dispatch both.
			await emitLicenseCreated();
			await context.database.client`
				update webhook_deliveries set next_attempt_at = clock_timestamp() - interval '1 second'
				where webhook_id = ${hookId}
			`;
			await createDispatcher().runOnce();

			const keyring = new Map([
				[key1.id, key1.secret],
				[key2.id, key2.secret],
			]);
			expect(captured.length).toBe(3);
			for (const call of captured) {
				const verified = verifyWebhook(
					Buffer.from(call.body),
					new Headers(call.headers),
					keyring,
					Number(call.headers["X-Keyzori-Timestamp"]),
				);
				expect(verified.event.event).toBe("license.created");
			}
			// Queued delivery 1 kept key1; post-activation delivery 2 used key2.
			const signingKeysUsed = new Set(
				captured.map((c) => c.headers["X-Keyzori-Signing-Key-Id"]),
			);
			expect(signingKeysUsed.has(key1.id)).toBe(true);
			expect(signingKeysUsed.has(key2.id)).toBe(true);

			// Terminal rows MUST wipe secretCiphertext = null and populate terminalAt.
			const settledRows = await context.database.orm
				.select()
				.from(deliveries)
				.where(eq(deliveries.webhookId, hookId));
			expect(settledRows).toHaveLength(2);
			for (const row of settledRows) {
				expect(row.state).toBe("succeeded");
				expect(row.secretCiphertext).toBeNull();
				expect(row.terminalAt).toBeInstanceOf(Date);
			}
		} finally {
			sendSpy.mockRestore();
			await service.disable({ ids: [hookId] }, context.operation());
		}
	});

	test("enforces single-flight per endpoint, pre-send vs post-send lease expiry, and send-marker rollback atomicity", async () => {
		const hook = await service.create(
			{
				url: "https://receiver.example/single-flight",
				events: ["license.created"],
				allGroups: true,
			},
			context.operation(),
		);
		const hookId = hook.data.id;
		await service.enable({ ids: [hookId] }, context.operation());
		await emitLicenseCreated();
		await emitLicenseCreated();

		// 1. Trigger failure on send_started_at rolls back attempts increment and never reaches transport!
		await context.database.client`
			create or replace function fail_send_marker() returns trigger language plpgsql as $$
			begin
				if NEW.send_started_at is not null then
					raise exception 'Simulated send marker crash';
				end if;
				return NEW;
			end $$;
			create trigger block_send_marker before update on public.webhook_delivery_attempts
				for each row execute function fail_send_marker();
		`.simple();

		const neverCalledSpy = spyOn(WebhookTransport.prototype, "send");
		try {
			await createDispatcher().runOnce();
			expect(neverCalledSpy).not.toHaveBeenCalled();

			// Delivery was claimed (send_started_at IS NULL, attempts still 0!).
			const [preSendClaim] = await context.database.orm
				.select()
				.from(deliveries)
				.where(eq(deliveries.webhookId, hookId));
			expect(preSendClaim?.attempts).toBe(0);
			expect(preSendClaim?.state).toBe("claimed");
		} finally {
			neverCalledSpy.mockRestore();
			await context.database.client`
				drop trigger block_send_marker on public.webhook_delivery_attempts;
				drop function fail_send_marker();
			`.simple();
		}

		// 2. Expiring that pre-send claim marks attempt 'lease_expired_before_send' without burning an attempt,
		// and two concurrent workers never dispatch two deliveries for the same endpoint simultaneously!
		await context.database.client`
			update webhook_deliveries set lease_until = clock_timestamp() - interval '1 second'
			where webhook_id = ${hookId};
			update webhooks set dispatch_failures = 0, dispatch_retry_at = null, last_error = null
			where id = ${hookId};
		`.simple();

		let activeForEndpoint = 0;
		let maxConcurrentForEndpoint = 0;
		const seenDeliveryIds: string[] = [];
		const sendSpy = spyOn(
			WebhookTransport.prototype,
			"send",
		).mockImplementation(async (_url, _body, headers) => {
			activeForEndpoint++;
			maxConcurrentForEndpoint = Math.max(
				maxConcurrentForEndpoint,
				activeForEndpoint,
			);
			seenDeliveryIds.push(headers["X-Keyzori-Delivery-Id"] ?? "");
			await Bun.sleep(25);
			activeForEndpoint--;
			return { status: 204, retryAfter: null };
		});

		try {
			await Promise.all([
				createDispatcher().runOnce(),
				createDispatcher().runOnce(),
			]);
			expect(maxConcurrentForEndpoint).toBe(1);
			expect(seenDeliveryIds).toHaveLength(2);

			const attempts = await context.database.orm
				.select()
				.from(deliveryAttempts);
			expect(
				attempts.some((a) => a.error === "lease_expired_before_send"),
			).toBe(true);
		} finally {
			sendSpy.mockRestore();
			await service.disable({ ids: [hookId] }, context.operation());
		}
	});

	test("aborts real in-flight TLS deliveries as cancelled on endpoint disable and pending/retryable on dispatcher shutdown", async () => {
		for (const mode of ["disable", "shutdown"] as const) {
			const hook = await service.create(
				{
					url: "https://receiver.example/hold",
					events: ["license.created"],
					allGroups: true,
				},
				context.operation(),
			);
			const hookId = hook.data.id;
			await service.enable({ ids: [hookId] }, context.operation());
			await emitLicenseCreated();

			const requestArrived = Promise.withResolvers<void>();
			const socketClosed = Promise.withResolvers<void>();
			const fixture = await webhookTlsFixture((req) => {
				req.socket.once("close", () => socketClosed.resolve());
				requestArrived.resolve();
			});

			const realSend = WebhookTransport.prototype.send;
			const tlsTransport = fixture.transport();
			const sendSpy = spyOn(
				WebhookTransport.prototype,
				"send",
			).mockImplementation((...args) => realSend.call(tlsTransport, ...args));

			const worker = createDispatcher();
			const pass = worker.runOnce();
			try {
				await requestArrived.promise;
				if (mode === "disable") {
					await service.disable({ ids: [hookId] }, context.operation());
				} else {
					worker.stop();
				}
				await socketClosed.promise;
				await pass;
				await worker.drain();

				const [row] = await context.database.orm
					.select()
					.from(deliveries)
					.where(eq(deliveries.webhookId, hookId));
				if (mode === "disable") {
					expect(row).toMatchObject({
						state: "cancelled",
						claimToken: null,
						leaseUntil: null,
						secretCiphertext: null,
					});
				} else {
					expect(row).toMatchObject({
						state: "pending",
						error: "shutdown_outcome_unknown",
						claimToken: null,
						leaseUntil: null,
					});
					expect(row?.secretCiphertext).not.toBeNull();
					await service.disable({ ids: [hookId] }, context.operation());
				}
			} finally {
				sendSpy.mockRestore();
				await fixture.close();
			}
		}
	});

	test("auto-disables endpoints on owner API-key revocation, enforces 1000-delivery backlog cap, and distinguishes replay from recover", async () => {
		const group = (
			await context.groups.create(
				{ name: "Webhook Group" },
				context.operation(),
			)
		).data.id;
		await context.groups.enable({ ids: [group] }, context.operation());

		const ownerKey = await context.apiKeys.create(
			{ name: "Webhook Owner" },
			context.operation(),
		);
		await context.apiKeys.update(
			{
				ids: [ownerKey.data.id],
				changes: {
					scopes: [
						"events:read",
						"licenses:read",
						"webhooks:create",
						"webhooks:read",
						"webhooks:enable",
						"webhooks:replay",
						"webhooks:recover",
					],
					allGroups: false,
					groupIds: [group],
				},
			},
			context.operation(),
		);
		await context.apiKeys.enable(
			{ ids: [ownerKey.data.id] },
			context.operation(),
		);
		const ownerPrincipal = await context.auth.authenticate(
			`Bearer ${ownerKey.credential}`,
		);
		const ownerOp = () => ({
			principal: ownerPrincipal,
			clientIp: "127.0.0.1",
			requestId: Bun.randomUUIDv7(),
			idempotencyKey: Bun.randomUUIDv7(),
		});

		const hook = await service.create(
			{
				url: "https://receiver.example/owned",
				events: ["license.created"],
				allGroups: false,
				groupIds: [group],
			},
			ownerOp(),
		);
		const hookId = hook.data.id;
		await service.enable({ ids: [hookId] }, ownerOp());
		await emitLicenseCreated(group);

		// 1. Rotating owner API key invalidates ownerCredentialHash -> dispatcher auto-disables & audits!
		const rotatedKey = await context.apiKeys.rotate(
			{ ids: [ownerKey.data.id] },
			context.operation(),
		);
		const sendSpy = spyOn(WebhookTransport.prototype, "send").mockResolvedValue(
			{
				status: 400, // Non-retryable 400 once re-enabled below
				retryAfter: null,
			},
		);

		try {
			await createDispatcher().runOnce();
			const [revokedHook] = await context.database.orm
				.select()
				.from(webhooks)
				.where(eq(webhooks.id, hookId));
			expect(revokedHook).toMatchObject({
				enabled: false,
				lastError: "owner_authority_revoked",
			});
			expect(sendSpy).not.toHaveBeenCalled();

			// Re-enabling with the newly rotated owner credential rebinds ownerCredentialHash!
			const newOwnerPrincipal = await context.auth.authenticate(
				`Bearer ${rotatedKey.data[0]!.credential}`,
			);
			const newOwnerOp = () => ({
				principal: newOwnerPrincipal,
				clientIp: "127.0.0.1",
				requestId: Bun.randomUUIDv7(),
				idempotencyKey: Bun.randomUUIDv7(),
			});
			await service.enable({ ids: [hookId] }, newOwnerOp());

			// Emit and settle a terminal failed (400) delivery -> test replay vs recover boundaries.
			await emitLicenseCreated(group);
			await createDispatcher().runOnce();
			const history = await service.deliveryHistory(
				new URLSearchParams({ webhookId: hookId }),
				newOwnerOp(),
			);
			if (!Array.isArray(history.data))
				throw new Error("Expected delivery history array");
			const failedDelivery = history.data.find((d) => d.state === "failed");
			expect(failedDelivery).toBeDefined();

			// Terminal delivery CANNOT be recovered (409), CAN be replayed with a new delivery ID + replayOf!
			await expect(
				service.recover(
					{
						ids: [failedDelivery!.id],
						confirm: true,
						reason: "Illegal recover on terminal",
					},
					newOwnerOp(),
				),
			).rejects.toMatchObject({ status: 409 });

			const replayed = await service.replay(
				{
					ids: [failedDelivery!.id],
					confirm: true,
					reason: "Manual replay after receiver fix",
				},
				newOwnerOp(),
			);
			const replayRow = replayed.data[0]!;
			expect(replayRow.id).not.toBe(failedDelivery!.id);
			expect(replayRow.replayOf).toBe(failedDelivery!.id);
			expect(replayRow.state).toBe("pending");

			// Pending delivery CANNOT be replayed (409), CAN be recovered preserving its exact delivery ID!
			await expect(
				service.replay(
					{
						ids: [replayRow.id],
						confirm: true,
						reason: "Illegal replay on pending",
					},
					newOwnerOp(),
				),
			).rejects.toMatchObject({ status: 409 });

			const recovered = await service.recover(
				{
					ids: [replayRow.id],
					confirm: true,
					reason: "Expedite pending delivery",
				},
				newOwnerOp(),
			);
			expect(recovered.data[0]?.id).toBe(replayRow.id);

			// 2. 1,000-row pending backlog cap rejects manual replay (409) and marks endpoint backlog_full on enqueue.
			const [storedHook] = await context.database.orm
				.select()
				.from(webhooks)
				.where(eq(webhooks.id, hookId));
			const now = new Date();
			const future = new Date(now.getTime() + 86_400_000);
			const filler = Array.from({ length: 999 }, () => {
				const evId = Bun.randomUUIDv7();
				return {
					id: Bun.randomUUIDv7(),
					webhookId: hookId,
					eventId: evId,
					groupId: group,
					global: false,
					endpointVersion: storedHook!.version,
					url: storedHook!.url,
					secretCiphertext: storedHook!.secretCiphertext,
					signingKeyId: storedHook!.signingKeyId,
					payload: {
						schemaVersion: 1 as const,
						id: evId,
						event: "license.created" as const,
						createdAt: now.toISOString(),
						resource: {
							type: "license" as const,
							id: Bun.randomUUIDv7(),
							revision: "1",
						},
						data: { licenseId: Bun.randomUUIDv7(), groupId: group },
					},
					state: "pending" as const,
					attempts: 0,
					nextAttemptAt: future,
					expiresAt: future,
				};
			});
			await context.database.orm.insert(deliveries).values(filler);

			// 1 (replayRow) + 999 (filler) = 1,000 pending deliveries -> replay refuses with 409 and dispatcher sets backlog_full!
			await expect(
				service.replay(
					{
						ids: [failedDelivery!.id],
						confirm: true,
						reason: "Backlog full check",
					},
					newOwnerOp(),
				),
			).rejects.toMatchObject({ status: 409 });

			await emitLicenseCreated(group);
			await createDispatcher().runOnce();
			const [cappedHook] = await context.database.orm
				.select()
				.from(webhooks)
				.where(eq(webhooks.id, hookId));
			expect(cappedHook?.lastError).toBe("backlog_full");
		} finally {
			sendSpy.mockRestore();
		}
	});
});
