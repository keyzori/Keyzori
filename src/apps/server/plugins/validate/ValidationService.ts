import { InputPolicy } from "../../core/http/InputPolicy";
import { HttpError } from "../../core/http/HttpError";
import { ValidationReader } from "./ValidationReader";
import { Eligibility } from "./Eligibility";
import { LicenseView } from "../licenses/LicenseView";
import type { AuthService } from "../../core/auth/AuthService";
import type { Database } from "../../core/database/Database";
import type { ClientIpResolver } from "../../core/http/ClientIpResolver";
import type { Redis } from "../../core/redis/Redis";
import type { SettingsService } from "../settings/SettingsService";
import type { FailureAuditService } from "../audits/FailureAuditService";
import type { MeterService } from "../licenses/MeterService";
import type { $ValidationInput } from "../../types/validation";
import type { $Operation } from "../../types/operation";

export class ValidationService {
	private readonly reader;
	constructor(
		database: Database,
		private readonly auth: AuthService,
		private readonly redis: Redis,
		settings: SettingsService,
		ip: ClientIpResolver,
		metering: MeterService,
		private readonly failures: FailureAuditService,
	) {
		this.reader = new ValidationReader(
			database,
			auth,
			new Eligibility(settings, ip),
			new LicenseView(metering),
		);
	}
	async validate(input: $ValidationInput, operation: $Operation) {
		this.auth.require(operation.principal, "licenses:validate");
		new InputPolicy().jsonText(input);
		try {
			if (!(await this.redis.ping(operation.deadlineAt)))
				throw new Error("Redis unavailable");
		} catch {
			throw new HttpError("SERVICE_UNAVAILABLE");
		}
		const result = await this.reader.read(
			input,
			operation.principal,
			operation.clientIp,
			operation.deadlineAt,
		);
		if (!result.data.valid)
			await this.failures.record(
				result.data.code,
				result.data.license?.id,
				operation,
				result.data.license?.groupId ?? null,
			);
		return result;
	}
}
