import { createHmac, timingSafeEqual } from "node:crypto";
import { Check } from "typebox/value";
import { eventEnvelopeSchema } from "../plugins/webhooks/events";
import type { $EventEnvelope } from "../types/webhooks";

const uuidPattern =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hex256Pattern = /^[0-9a-f]{64}$/i;
const signaturePattern = /^v1=[0-9a-f]{64}$/i;
const timestampPattern = /^(?:0|[1-9]\d{0,11})$/;
const maxPayloadBytes = 32768;
const maxClockSkewSeconds = 300;

function isEventEnvelope(value: unknown): value is $EventEnvelope {
	return Check(eventEnvelopeSchema, value);
}

/**
 * Verify raw request bytes before parsing JSON or running side effects.
 * Callers must durably deduplicate `deliveryId` / `event.id` in the same
 * transaction as downstream work and return 2xx only after commit.
 */
export function verifyWebhook(
	bytes: Uint8Array,
	headers: Headers,
	secrets: ReadonlyMap<string, string>,
	nowSeconds = Math.floor(Date.now() / 1000),
): { deliveryId: string; event: $EventEnvelope } {
	const deliveryId = headers.get("x-keyzori-delivery-id") ?? "";
	const eventId = headers.get("x-keyzori-event-id") ?? "";
	const timestamp = headers.get("x-keyzori-timestamp") ?? "";
	const keyId = headers.get("x-keyzori-signing-key-id") ?? "";
	const signature = headers.get("x-keyzori-signature") ?? "";
	const secret = secrets.get(keyId);
	if (
		bytes.byteLength > maxPayloadBytes ||
		!uuidPattern.test(deliveryId) ||
		!uuidPattern.test(eventId) ||
		!timestampPattern.test(timestamp) ||
		Math.abs(nowSeconds - Number(timestamp)) > maxClockSkewSeconds ||
		!secret ||
		!hex256Pattern.test(secret) ||
		!signaturePattern.test(signature)
	)
		throw new Error("Invalid webhook authentication");

	const expected = createHmac("sha256", Buffer.from(secret, "hex"))
		.update(`${timestamp}.${deliveryId}.`)
		.update(bytes)
		.digest();
	const supplied = Buffer.from(signature.slice(3), "hex");
	if (
		expected.byteLength !== supplied.byteLength ||
		!timingSafeEqual(expected, supplied)
	)
		throw new Error("Invalid webhook signature");

	let parsed: unknown;
	try {
		parsed = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(bytes),
		);
	} catch {
		throw new Error("Invalid webhook event");
	}
	if (!isEventEnvelope(parsed) || parsed.id !== eventId)
		throw new Error("Invalid webhook event");

	return { deliveryId, event: parsed };
}
