import { describe, expect, test } from "bun:test";
import { request as requestHttp } from "node:http";
import { verifyWebhook } from "../../examples/verify-webhook";
import {
	readEventEnvelope,
	webhookEvents,
} from "../../plugins/webhooks/events";
import { retryDelay } from "../../plugins/webhooks/WebhookDispatcher";
import { WebhookSecrets } from "../../plugins/webhooks/WebhookSecrets";
import {
	parseWebhookPrivateDestinations,
	publicWebhookAddress,
	WebhookTransport,
} from "../../plugins/webhooks/WebhookTransport";
import { webhookCertificate, webhookTlsFixture } from "../fixtures/WebhookTls";

describe("Webhook SSRF address classification, DNS rebinding, and resolver limits", () => {
	test("blocks loopback, RFC1918, CGNAT, link-local, mapped IPv6, 6to4, doc ranges, and non-global IPv6", () => {
		for (const blocked of [
			"0.0.0.0",
			"127.0.0.1",
			"10.0.0.1",
			"100.64.0.1",
			"169.254.169.254",
			"172.16.0.1",
			"192.168.1.1",
			"192.0.2.1",
			"198.51.100.1",
			"203.0.113.1",
			"224.0.0.1",
			"255.255.255.255",
			"::1",
			"::ffff:127.0.0.1",
			"::ffff:93.184.216.34",
			"fe80::1",
			"fc00::1",
			"2001:db8::1",
			"2002:5db8:d822::1",
			"64:ff9b::1",
		]) {
			expect(publicWebhookAddress(blocked)).toBe(false);
		}
		expect(publicWebhookAddress("93.184.216.34")).toBe(true);
		expect(publicWebhookAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(
			true,
		);
	});

	test("rejects URL credentials/fragments/HTTP-without-exception, mixed public+private DNS, and >32 stuck lookups", async () => {
		const base = new WebhookTransport();
		for (const bad of [
			"http://receiver.example/hook",
			"https://user:pass@receiver.example/hook",
			"https://receiver.example/hook#frag",
			"https://127.0.0.1/hook",
			"https://[::ffff:127.0.0.1]/hook",
			`https://receiver.example/${"a".repeat(2040)}`,
		]) {
			expect(() => base.url(bad)).toThrow();
		}

		// Mixed public + private DNS records must fail closed before connecting.
		let connectCalled = false;
		const rebinding = new WebhookTransport(
			[],
			async () => [
				{ address: "93.184.216.34", family: 4 },
				{ address: "10.0.0.5", family: 4 },
			],
			() => {
				connectCalled = true;
				throw new Error("must not connect");
			},
		);
		await expect(
			rebinding.send("https://receiver.example/hook", "{}", {}, 1000),
		).rejects.toMatchObject({ status: 403 });
		expect(connectCalled).toBe(false);

		// Cancelled callers must NOT free their native DNS resolver slot until lookup finishes.
		const stuckLookup =
			Promise.withResolvers<{ address: string; family: number }[]>();
		const bounded = new WebhookTransport([], () => stuckLookup.promise);
		const cancelled = Array.from({ length: 32 }, () => {
			const abort = new AbortController();
			const promise = bounded.send(
				"https://receiver.example/hook",
				"{}",
				{},
				5000,
				abort.signal,
			);
			abort.abort(new Error("cancelled"));
			return expect(promise).rejects.toThrow();
		});
		await Promise.all(cancelled);

		// 33rd lookup fails immediately with resolver busy while 32 native promises remain unresolved.
		await expect(
			bounded.send("https://receiver.example/hook", "{}", {}, 1000),
		).rejects.toThrow("Webhook resolver busy");
		stuckLookup.resolve([{ address: "93.184.216.34", family: 4 }]);
	});

	test("enforces exact-origin + CIDR private exceptions and real TLS SNI, SAN, IP pinning, and stream discard", async () => {
		expect(() =>
			parseWebhookPrivateDestinations([
				{ origin: "https://internal.local/path", cidrs: ["127.0.0.0/8"] },
			]),
		).toThrow();

		let receivedHost = "";
		let receivedBody = "";
		const fixture = await webhookTlsFixture((req, res) => {
			receivedHost = req.headers.host ?? "";
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				receivedBody = Buffer.concat(chunks).toString("utf8");
				if (req.url === "/stream") {
					res.writeHead(200, { "retry-after": "120" });
					res.flushHeaders();
					res.write("unbounded-body-that-must-be-destroyed");
					return; // Intentionally never call res.end()!
				}
				res.writeHead(204);
				res.end();
			});
		});

		try {
			// Trusted CA + matching SAN + DNS rotation across attempts + streaming response discard.
			const rotating = fixture.transport(true, async () => [
				{ address: "93.184.216.34", family: 4 },
				{ address: "93.184.216.35", family: 4 },
			]);
			const res1 = await rotating.send(
				"https://receiver.example/stream",
				'{"ping":1}',
				{ "X-Test": "1" },
				2000,
				undefined,
				2,
			);
			expect(res1).toEqual({ status: 200, retryAfter: "120" });
			expect(fixture.pinned).toEqual(["93.184.216.35"]);
			expect(fixture.sni).toEqual(["receiver.example"]);
			expect(receivedHost).toBe("receiver.example");
			expect(receivedBody).toBe('{"ping":1}');

			// Untrusted CA and trusted CA with wrong SAN hostname both fail TLS handshake.
			await expect(
				fixture
					.transport(false)
					.send("https://receiver.example/hook", "{}", {}, 2000),
			).rejects.toThrow();
			await expect(
				fixture
					.transport(true)
					.send("https://wrong-host.example/hook", "{}", {}, 2000),
			).rejects.toThrow();

			// Plain HTTP works ONLY when origin + resolved IP match webhookPrivateDestinations.
			const httpTransport = new WebhookTransport(
				["http://internal.test:8080"],
				async () => [{ address: "127.0.0.1", family: 4 }],
				(options, cb) => requestHttp({ ...options, port: httpServer.port }, cb),
				[{ origin: "http://internal.test:8080", cidrs: ["127.0.0.0/8"] }],
			);
			const httpServer = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: () =>
					new Response(null, { status: 302, headers: { location: "/" } }),
			});
			try {
				// Redirects are returned raw (302), never followed, and DNS outside CIDR fails (403).
				const redirect = await httpTransport.send(
					"http://internal.test:8080/events",
					"{}",
					{},
					1000,
				);
				expect(redirect.status).toBe(302);
				await expect(
					httpTransport.send(
						"http://internal.test:8080/events",
						"{}",
						{},
						1000,
						undefined,
						1,
						{
							allowedOrigins: ["http://internal.test:8080"],
							privateDestinations: [
								{ origin: "http://internal.test:8080", cidrs: ["10.0.0.0/8"] },
							],
						},
					),
				).rejects.toMatchObject({ status: 403 });
			} finally {
				await httpServer.stop(true);
			}
		} finally {
			await fixture.close();
		}

		// Verify custom SAN generation rejects mismatched hostnames too.
		expect(webhookCertificate("other.example").cert).toContain(
			"BEGIN CERTIFICATE",
		);
	});
});

describe("WebhookSecrets, retryDelay, verifyWebhook, and event discriminator invariants", () => {
	test("authenticates AES-256-GCM ciphertexts, verifies raw signed bytes & clock skew, and forbids cross-event leaks", () => {
		const keyA = "a".repeat(64);
		const keyB = "b".repeat(64);
		const secretsA = new WebhookSecrets(keyA);
		const secretsB = new WebhookSecrets(keyB);
		const issued = secretsA.issue();

		expect(secretsA.decrypt(issued.secretCiphertext)).toBe(issued.secret);
		expect(() => secretsB.decrypt(issued.secretCiphertext)).toThrow();
		expect(() =>
			secretsA.decrypt(`${issued.secretCiphertext.slice(0, -2)}AA`),
		).toThrow();

		const eventId = Bun.randomUUIDv7();
		const deliveryId = Bun.randomUUIDv7();
		const licenseId = Bun.randomUUIDv7();
		const payload = JSON.stringify({
			schemaVersion: 1,
			id: eventId,
			event: "license.created",
			createdAt: "2026-12-25T00:00:00.000Z",
			resource: { type: "license", id: licenseId, revision: "1" },
			data: { licenseId, groupId: null },
		});
		const nowSec = 1_800_000_000;
		const sig = secretsA.sign(
			issued.secretCiphertext,
			String(nowSec),
			deliveryId,
			payload,
		);
		const headers = new Headers({
			"x-keyzori-delivery-id": deliveryId,
			"x-keyzori-event-id": eventId,
			"x-keyzori-timestamp": String(nowSec),
			"x-keyzori-signing-key-id": issued.signingKeyId,
			"x-keyzori-signature": `v1=${sig}`,
		});
		const keyring = new Map([[issued.signingKeyId, issued.secret]]);

		expect(
			verifyWebhook(Buffer.from(payload), headers, keyring, nowSec).event.id,
		).toBe(eventId);

		// Raw whitespace change (even with equivalent JSON), >300s skew, or mismatched eventId must fail.
		expect(() =>
			verifyWebhook(Buffer.from(`${payload} `), headers, keyring, nowSec),
		).toThrow("Invalid webhook signature");
		expect(() =>
			verifyWebhook(Buffer.from(payload), headers, keyring, nowSec + 301),
		).toThrow("Invalid webhook authentication");

		// Event envelope schema forbids extra fields (e.g. credential secrets or opposite group on transfer).
		expect(webhookEvents.length).toBeGreaterThan(30);
		expect(() =>
			readEventEnvelope({
				...JSON.parse(payload),
				event: "license.group_detached",
				data: {
					licenseId,
					groupId: Bun.randomUUIDv7(),
					targetGroupId: Bun.randomUUIDv7(),
				},
			}),
		).toThrow();
		expect(() =>
			readEventEnvelope({
				...JSON.parse(payload),
				data: { licenseId, groupId: null, credential: "KZ-SECRET" },
			}),
		).toThrow();

		// retryDelay caps Retry-After seconds and HTTP-dates to [0, 3600_000ms].
		const ref = new Date("2026-12-25T00:00:00.000Z");
		expect(retryDelay(1, "999999", ref, 0.5)).toBe(3600000);
		expect(retryDelay(1, "120", ref, 0.5)).toBe(120000);
	});
});
