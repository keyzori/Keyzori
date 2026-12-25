import { sql, type SQL } from "drizzle-orm";
import { groups } from "../../core/database/schema/groups";
import { users } from "../../core/database/schema/users";
import { licenses } from "../../core/database/schema/licenses";
import { hardware } from "../../core/database/schema/hardware";
import { ips } from "../../core/database/schema/ips";
import { settings } from "../../core/database/schema/settings";
import { Decision } from "./Decision";
import type { $Transaction } from "../../types/database";
import type { $License } from "../../types/licenses";
import type { $Settings } from "../../types/settings";
import type { $ValidationInput } from "../../types/validation";
import type { ClientIpResolver } from "../../core/http/ClientIpResolver";
import type { SettingsService } from "../settings/SettingsService";

export function eligibilityColumns(
	hardwareId: string | SQL | undefined,
	clientIp: string | SQL,
) {
	return {
		groupEnabled: groups.enabled,
		groupReason: groups.disabledReason,
		userEnabled: users.enabled,
		userReason: users.disabledReason,
		storedSettings: { version: settings.version, value: settings.value },
		hardwareRegistered: sql<boolean>`case when ${licenses.deviceLimit} > 0 then exists(
			select 1 from ${hardware} where ${hardware.licenseId} = ${licenses.id}
			and ${hardware.hardwareId} = ${hardwareId ?? null}
		) else false end`,
		ipRegistered: sql<boolean>`case when ${licenses.ipLimit} > 0 then exists(
			select 1 from ${ips} where ${ips.licenseId} = ${licenses.id}
			and ${ips.ip} = ${clientIp}::inet
		) else false end`,
	};
}

type Policy = {
	groupEnabled: boolean | null;
	groupReason: string | null;
	userEnabled: boolean | null;
	userReason: string | null;
	storedSettings: { version: number; value: $Settings } | null;
	hardwareRegistered: boolean;
	ipRegistered: boolean;
};

/** Eligibility observes registrations and never enrols devices or addresses. */
export class Eligibility {
	constructor(
		private readonly settings: SettingsService,
		private readonly ip: ClientIpResolver,
	) { }
	async decide(
		tx: $Transaction,
		license: Pick<
			$License,
			| "enabled"
			| "disabledReason"
			| "expiresAt"
			| "groupId"
			| "userId"
			| "allowedIps"
			| "deviceLimit"
			| "ipLimit"
		>,
		input: Omit<$ValidationInput, "license">,
		clientIp: string,
		now: Date,
		policy: Policy,
	): Promise<Decision> {
		if (!license.enabled)
			return new Decision("LICENSE_DISABLED", license.disabledReason);
		if (license.expiresAt && now >= license.expiresAt)
			return new Decision("LICENSE_EXPIRED");
		if (
			input.expectedGroupId !== undefined &&
			(input.expectedGroupId?.toLowerCase() ?? null) !== license.groupId
		)
			return new Decision("GROUP_NOT_ALLOWED");
		if (
			input.userId !== undefined &&
			input.userId.toLowerCase() !== license.userId
		)
			return new Decision("USER_NOT_ALLOWED");
		if (license.groupId && !policy.groupEnabled)
			return new Decision("GROUP_DISABLED", policy.groupReason);
		if (license.userId && !policy.userEnabled)
			return new Decision("USER_DISABLED", policy.userReason);
		const settings = this.settings.decode(policy.storedSettings);
		if (await this.ip.matches(tx, clientIp, settings.globalDeniedIps))
			return new Decision("IP_BLOCKED");
		if (
			license.allowedIps.length &&
			!(await this.ip.matches(tx, clientIp, license.allowedIps))
		)
			return new Decision("IP_NOT_ALLOWED");
		if (license.deviceLimit !== null) {
			if (!input.hardwareId) return new Decision("HARDWARE_ID_REQUIRED");
			if (!policy.hardwareRegistered)
				return new Decision("DEVICE_NOT_REGISTERED");
		}
		if (license.ipLimit !== null && !policy.ipRegistered)
			return new Decision("IP_NOT_REGISTERED");
		return new Decision("VALID");
	}
}
