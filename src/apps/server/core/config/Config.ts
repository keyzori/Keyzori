import { hkdfSync } from "node:crypto";
import { isIP } from "node:net";
import type { $Environment } from "../../types/config";

export class ConfigError extends Error {
	readonly code = "INVALID_CONFIGURATION";
	constructor(
		readonly setting: string,
		problem: string,
	) {
		super(`${setting} ${problem}`);
		this.name = "ConfigError";
	}
}

/** Derives a domain-separated 256-bit webhook encryption key from the master key. */
export function deriveWebhookEncryptionKey(masterKey: string) {
	if (!/^kz_key_[a-fA-F0-9]{64}$/.test(masterKey))
		throw new ConfigError(
			"KZ_MASTER_KEY",
			"must use kz_key_ followed by 64 hexadecimal characters",
		);
	return Buffer.from(
		hkdfSync(
			"sha256",
			Buffer.from(masterKey.slice("kz_key_".length), "hex"),
			Buffer.from("keyzori:v3", "utf8"),
			Buffer.from("webhook-secret-encryption:v1", "utf8"),
			32,
		),
	).toString("hex");
}

export class Config {
	static readonly defaultPoolSize = 10;
	static listener(environment: $Environment = Bun.env) {
		const host = environment.KZ_API_HOST ?? "0.0.0.0";
		if (!isIP(host) || host.includes("%"))
			throw new ConfigError("KZ_API_HOST", "must be an IP address");
		return {
			host,
			port: Config.integer(environment, "KZ_API_PORT", 6284, 65535),
		};
	}
	/** Reads only database settings, so migration jobs need no API or Redis secrets. */
	static database(
		environment: $Environment = Bun.env,
		migration: boolean | "restore" | "startup" = false,
	) {
		const name =
			migration === "restore" ||
				migration === "startup" ||
				(migration && environment.KZ_MIGRATION_DATABASE_URL)
				? "KZ_MIGRATION_DATABASE_URL"
				: "KZ_DATABASE_URL";
		return {
			databaseUrl: Config.url(environment, name, ["postgres:", "postgresql:"]),
			poolSize: Config.defaultPoolSize,
		};
	}
	readonly databaseUrl;
	readonly redisUrl;
	readonly masterKey;
	readonly webhookEncryptionKey: string;
	readonly host: string;
	readonly port;
	readonly poolSize;
	readonly trustedProxies;
	readonly clientIpHeaders: string[];
	readonly logLevel: "debug" | "info" | "warn" | "error";

	constructor(environment: $Environment = Bun.env) {
		const database = Config.database(environment);
		this.databaseUrl = database.databaseUrl;
		this.poolSize = database.poolSize;
		this.redisUrl = Config.url(environment, "KZ_REDIS_URL", [
			"redis:",
			"rediss:",
		]);
		this.masterKey = Config.required(environment, "KZ_MASTER_KEY");
		this.webhookEncryptionKey = deriveWebhookEncryptionKey(this.masterKey);
		const listener = Config.listener(environment);
		this.host = listener.host;
		this.port = listener.port;
		this.trustedProxies = this.list(
			environment.KZ_TRUSTED_PROXIES,
			"KZ_TRUSTED_PROXIES",
		);
		for (const address of this.trustedProxies) {
			const [host, mask, extra] = address.split("/");
			const family = host ? isIP(host) : 0;
			if (
				!family ||
				host?.includes("%") ||
				extra !== undefined ||
				(mask !== undefined &&
					(!/^(0|[1-9][0-9]*)$/.test(mask) ||
						Number(mask) > (family === 4 ? 32 : 128)))
			) {
				throw new ConfigError(
					"KZ_TRUSTED_PROXIES",
					"must contain IP addresses or CIDRs",
				);
			}
		}
		this.clientIpHeaders = this.trustedProxies.length
			? ["x-forwarded-for"]
			: [];
		const level = environment.KZ_LOG_LEVEL ?? "info";
		if (
			level !== "debug" &&
			level !== "info" &&
			level !== "warn" &&
			level !== "error"
		) {
			throw new ConfigError("KZ_LOG_LEVEL", "is invalid");
		}
		this.logLevel = level;
	}

	withDatabaseUrl(databaseUrl: string) {
		return new Config({
			KZ_DATABASE_URL: databaseUrl,
			KZ_REDIS_URL: this.redisUrl,
			KZ_MASTER_KEY: this.masterKey,
			KZ_API_HOST: this.host,
			KZ_API_PORT: String(this.port),
			KZ_LOG_LEVEL: this.logLevel,
			KZ_TRUSTED_PROXIES: this.trustedProxies.join(","),
		});
	}

	private static required(environment: $Environment, name: string) {
		const value = environment[name];
		if (!value) throw new ConfigError(name, "is required");
		return value;
	}

	private static url(
		environment: $Environment,
		name: string,
		protocols: string[],
	) {
		const value = Config.required(environment, name);
		try {
			const parsed = new URL(value);
			if (
				value.trim() !== value ||
				!protocols.includes(parsed.protocol) ||
				!parsed.hostname ||
				parsed.hash
			) {
				throw new Error("Invalid URL");
			}
		} catch {
			throw new ConfigError(name, "must be a supported connection URL");
		}
		return value;
	}

	private static integer(
		environment: $Environment,
		name: string,
		fallback: number,
		maximum: number,
	) {
		const value = environment[name];
		if (value === undefined) return fallback;
		if (
			!/^[1-9][0-9]*$/.test(value) ||
			!Number.isSafeInteger(Number(value)) ||
			Number(value) > maximum
		) {
			throw new ConfigError(name, `must be an integer from 1 to ${maximum}`);
		}
		return Number(value);
	}

	private list(value: string | undefined, name: string) {
		if (value === undefined || value === "") return [];
		const values = value.split(",").map((item) => item.trim());
		if (values.some((item) => !item))
			throw new ConfigError(name, "contains an empty list entry");
		return values;
	}
}
