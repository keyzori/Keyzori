import { Database } from "./database/Database";
import { Redis } from "./redis/Redis";
import { AuthService } from "./auth/AuthService";
import { ClientIpResolver } from "./http/ClientIpResolver";
import { ClientVersionPolicy } from "./http/ClientVersionPolicy";
import { RequestService } from "./http/RequestService";
import { RequestTracker } from "./http/RequestTracker";
import { RateLimiter } from "./http/RateLimiter";
import { Metrics } from "./observability/Metrics";
import { Logger } from "./observability/Logger";
import { WebhookQueueObserver } from "./observability/WebhookQueueObserver";
import { KeyGenerator } from "./security/KeyGenerator";
import { IdempotencyService } from "./security/IdempotencyService";
import { ApiKeyService } from "../plugins/api-keys/ApiKeyService";
import { AuditService } from "../plugins/audits/AuditService";
import { FailureAuditService } from "../plugins/audits/FailureAuditService";
import { HealthService } from "../plugins/health/HealthService";
import { GroupService } from "../plugins/groups/GroupService";
import { ActivityService } from "../plugins/activity/ActivityService";
import { LicenseService } from "../plugins/licenses/LicenseService";
import { UsageHistory } from "../plugins/licenses/UsageHistory";
import { LicenseDeletion } from "../plugins/licenses/LicenseDeletion";
import { MeterService } from "../plugins/licenses/MeterService";
import { SettingsService } from "../plugins/settings/SettingsService";
import { UserService } from "../plugins/users/UserService";
import { ValidationService } from "../plugins/validate/ValidationService";
import { EventService } from "../plugins/webhooks/EventService";
import { WebhookService } from "../plugins/webhooks/WebhookService";
import { WebhookDispatcher } from "../plugins/webhooks/WebhookDispatcher";
import type { Config } from "./config/Config";
import { version } from "../version";

export type ServerServiceOptions = {
	isolatePublication?: boolean;
	poolSize?: number;
	maxInFlight?: number;
	peerRequestsPerMinute?: number;
	maxStreams?: number;
	maxClientVersionLag?: number;
};

export class ServerServices {
	readonly database;
	readonly publicationDatabase;
	readonly redis;
	readonly logger;
	readonly metrics = new Metrics();
	readonly tracker;
	readonly auth;
	readonly audit;
	readonly ip;
	readonly settings;
	readonly requests;
	readonly apiKeys;
	readonly health;
	readonly groups;
	readonly activity;
	readonly licenses;
	readonly usage;
	readonly meters;
	readonly users;
	readonly validation;
	readonly webhooks;
	readonly dispatcher;
	readonly webhookQueue;
	constructor(
		config: Config,
		rateLimitNamespace?: string,
		options: ServerServiceOptions = {},
	) {
		const poolSize = options.poolSize ?? config.poolSize;
		const maxInFlight = options.maxInFlight ?? 128;
		const peerRequestsPerMinute = options.peerRequestsPerMinute ?? 600;
		const maxStreams = options.maxStreams ?? 100;
		const maxClientVersionLag = options.maxClientVersionLag ?? 2;
		// Keep the sum of both pools within the configured per-process budget.
		this.publicationDatabase =
			options.isolatePublication && poolSize > 1
				? new Database(config.databaseUrl, 1, this.metrics)
				: undefined;
		this.database = new Database(
			config.databaseUrl,
			poolSize - (this.publicationDatabase ? 1 : 0),
			this.metrics,
		);
		this.redis = new Redis(config.redisUrl);
		this.webhookQueue = new WebhookQueueObserver(this.database, this.metrics);

		this.tracker = new RequestTracker(this.metrics);
		this.logger = new Logger(config.logLevel);
		this.auth = new AuthService(this.database, config.masterKey);
		this.audit = new AuditService();
		this.ip = new ClientIpResolver(
			this.database,
			config.trustedProxies,
			config.clientIpHeaders,
		);
		this.settings = new SettingsService(this.database, this.audit, this.ip);
		this.requests = new RequestService(
			this.auth,
			this.ip,
			new RateLimiter(this.redis, rateLimitNamespace),
			this.settings,
			this.tracker,
			maxInFlight,
			peerRequestsPerMinute,
			this.metrics,
			Math.min(this.redis.maxPending, 16 * this.database.poolSize),
			new ClientVersionPolicy(version, maxClientVersionLag),
		);
		const idem = new IdempotencyService(
			this.database,
			this.settings,
			this.auth,
		);
		const events = new EventService();
		this.activity = new ActivityService(
			this.database,
			this.auth,
			this.redis,
			[],
			maxStreams,
			{},
			this.metrics,
			this.settings,
			this.publicationDatabase,
		);
		this.meters = new MeterService(this.audit, events);
		const deletion = new LicenseDeletion(this.audit, events);
		this.apiKeys = new ApiKeyService(
			this.database,
			this.audit,
			this.settings,
			idem,
		);
		this.health = new HealthService(
			this.database,
			this.redis,
			this.tracker,
			this.metrics,
			version,
		);
		this.groups = new GroupService(
			this.database,
			this.auth,
			this.audit,
			events,
			this.settings,
			idem,
			new KeyGenerator(),
		);
		this.licenses = new LicenseService(
			this.database,
			this.auth,
			this.audit,
			events,
			this.settings,
			idem,
			this.meters,
			deletion,
			this.ip,
		);
		this.usage = new UsageHistory(this.database, this.auth);
		this.users = new UserService(
			this.database,
			this.auth,
			this.audit,
			events,
			this.settings,
			idem,
			deletion,
		);
		this.validation = new ValidationService(
			this.database,
			this.auth,
			this.redis,
			this.settings,
			this.ip,
			this.meters,
			new FailureAuditService(
				this.database,
				this.redis,
				this.audit,
				events,
				this.settings,
			),
		);
		this.webhooks = new WebhookService(
			this.database,
			this.auth,
			this.audit,
			this.settings,
			idem,
			{
				encryptionKey: config.webhookEncryptionKey,
			},
		);
		this.dispatcher = new WebhookDispatcher(
			this.database,
			this.settings,
			this.metrics,
			this.auth,
			config.webhookEncryptionKey,
		);
	}
}
