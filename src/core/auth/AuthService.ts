import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { apiKeys } from "../database/schema/apiKeys";
import { ReadBatch } from "../database/ReadBatch";
import { apiKeyGrantIds } from "./apiKeyGrants";
import { SecretHasher } from "../security/SecretHasher";
import { ScopeService } from "./ScopeService";
import { HttpError } from "../http/HttpError";
import type { Database } from "../database/Database";
import type { $Principal } from "../../types/auth";
import type { $Transaction } from "../../types/database";
import type { $ApiKey } from "../../types/apiKeys";

type ApiPrincipal = Extract<$Principal, { kind: "api" }>;
type KeySnapshot = { key: $ApiKey; groupIds: string[]; now: Date };
type CredentialEvidence =
	| Extract<$Principal, { kind: "root" }>
	| (Pick<ApiPrincipal, "kind" | "id" | "credentialHash"> &
			Partial<ApiPrincipal>);

export function requireUnexpired(principal: $Principal, now: Date) {
	if (
		principal.kind === "api" &&
		principal.expiresAt !== null &&
		principal.expiresAt <= now
	)
		throw new HttpError("UNAUTHORIZED");
}

export class AuthService {
	private readonly hasher = new SecretHasher();
	private readonly scopes = new ScopeService();
	private readonly masterHash;
	private readonly credentials = new ReadBatch<string, KeySnapshot | undefined>(
		(ids, deadline) =>
			this.database.transaction(
				async (tx) => {
					const rows = await this.snapshots(tx, [...new Set(ids)]);
					const byId = new Map(rows.map((row) => [row.key.id, row]));
					return ids.map((id) => byId.get(id));
				},
				"read",
				deadline,
			),
	);
	constructor(
		private readonly database: Pick<Database, "transaction">,
		master: string,
	) {
		this.masterHash = this.hasher.hash(master);
	}

	async authenticate(
		header: string | null,
		deadlineAt?: number,
	): Promise<$Principal> {
		if (deadlineAt !== undefined && Date.now() >= deadlineAt)
			throw new HttpError("SERVICE_UNAVAILABLE");
		const credential = header?.match(/^Bearer ([^\r\n]+)$/i)?.[1];
		if (!credential || credential.length > 4096)
			throw new HttpError("UNAUTHORIZED");
		if (this.hasher.matches(credential, this.masterHash))
			return { kind: "root", id: "root", name: "Root", scopes: [] };
		const parsed =
			/^kz_key_([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})_([a-f0-9]{64})$/.exec(
				credential,
			);
		const id = parsed?.[1]?.toLowerCase();
		const secret = parsed?.[2];
		if (!id || !secret) throw new HttpError("UNAUTHORIZED");
		const snapshot = await this.credentials.get(id, deadlineAt);
		const principal = this.verify(snapshot, secret);
		if (snapshot && !this.touchDue(snapshot)) return principal;
		// Attribution is a write. Recheck the credential and its grants in the
		// caller's own transaction before touching a key last used a minute ago.
		return this.database.transaction(
			async (tx) => {
				const [current] = await this.snapshots(tx, [id]);
				if (!current) throw new HttpError("UNAUTHORIZED");
				const verified = this.verify(current, secret);
				const { key, now } = current;
				if (this.touchDue(current))
					await tx
						.update(apiKeys)
						.set({ lastUsedAt: now })
						.where(
							and(
								eq(apiKeys.id, key.id),
								eq(apiKeys.grantGeneration, key.grantGeneration),
								or(
									isNull(apiKeys.lastUsedAt),
									lte(apiKeys.lastUsedAt, new Date(now.getTime() - 60000)),
								),
							),
						);
				return verified;
			},
			"read",
			deadlineAt,
		);
	}
	private snapshots(tx: $Transaction, ids: string[]) {
		return tx
			.select({
				key: apiKeys,
				groupIds: apiKeyGrantIds,
				now: sql<Date>`clock_timestamp()`,
			})
			.from(apiKeys)
			.where(inArray(apiKeys.id, ids));
	}
	private verify(snapshot: KeySnapshot | undefined, secret: string) {
		if (!snapshot || !this.hasher.matches(secret, snapshot.key.secretHash))
			throw new HttpError("UNAUTHORIZED");
		this.active(snapshot.key, snapshot.now);
		return this.principal(snapshot.key, snapshot.groupIds);
	}
	private touchDue({ key, now }: KeySnapshot) {
		return !key.lastUsedAt || now.getTime() - key.lastUsedAt.getTime() >= 60000;
	}

	/**
	 * Rechecks a key and holds a shared row lock until this transaction ends.
	 * Grant edits, disable, deletion and rotation wait for authorized work; later
	 * transactions see those changes. Acquire this lock before resource locks.
	 */
	async authorize(
		tx: $Transaction,
		principal: CredentialEvidence,
		scope: string,
	): Promise<$Principal> {
		if (principal.kind === "root") return principal;
		const credential = and(
			eq(apiKeys.id, principal.id),
			eq(apiKeys.secretHash, principal.credentialHash),
		);
		const lock = tx
			.select({ id: apiKeys.id })
			.from(apiKeys)
			.where(credential)
			.for("share");
		const snapshot = tx
			.select({
				key: apiKeys,
				groupIds: apiKeyGrantIds,
				now: sql<Date>`clock_timestamp()`,
			})
			.from(apiKeys)
			.where(credential);
		// Bun executes the two statements in order on the reserved connection.
		// READ COMMITTED takes the grant snapshot after any wait for rotation or revocation.
		const [[locked], [row]] = await Promise.all([
			lock.execute(),
			snapshot.execute(),
		]);
		if (!locked || !row || row.key.secretHash !== principal.credentialHash)
			throw new HttpError("UNAUTHORIZED");
		this.active(row.key, row.now);
		const current = this.principal(row.key, row.groupIds);
		this.require(current, scope);
		return current;
	}

	require(principal: $Principal, scope: string) {
		if (principal.kind === "root") return;
		if (!this.scopes.allows(principal.scopes, scope))
			throw new HttpError("FORBIDDEN");
	}

	requireGroup(principal: $Principal, groupId: string | null) {
		if (principal.kind === "root" || principal.allGroups) return;
		if (groupId === null || !principal.groupIds.includes(groupId.toLowerCase()))
			throw new HttpError("FORBIDDEN");
	}

	/** SQL predicate for a group ID column, including nullable licence groups. */
	groupFilter(principal: $Principal, column: AnyPgColumn) {
		if (principal.kind === "root" || principal.allGroups) return undefined;
		return principal.groupIds.length
			? inArray(column, principal.groupIds)
			: sql`false`;
	}

	requireAllGroups(principal: $Principal) {
		if (principal.kind !== "root" && !principal.allGroups)
			throw new HttpError("FORBIDDEN");
	}

	/** Call with freshly authorized (row-locked) evidence and the post-resource-lock DB clock. */
	requireUnexpired(principal: $Principal, now: Date) {
		requireUnexpired(principal, now);
	}

	private active(key: $ApiKey, now: Date) {
		if (!key.enabled || (key.expiresAt && key.expiresAt <= now))
			throw new HttpError("UNAUTHORIZED");
		if (!this.scopes.validStored(key.scopes)) throw new HttpError("FORBIDDEN");
	}

	private principal(key: $ApiKey, groupIds: string[]): $Principal {
		return {
			kind: "api",
			id: key.id,
			name: key.name,
			scopes: [...key.scopes],
			credentialHash: key.secretHash,
			grantGeneration: String(key.grantGeneration),
			expiresAt: key.expiresAt && new Date(key.expiresAt),
			allGroups: key.allGroups,
			groupIds: [...groupIds],
		};
	}
}
