import { version } from "../../version";
import { HttpError } from "./HttpError";

type ParsedSemver = {
	major: number;
	minor: number;
	patch: number;
	channel?: string;
	counter?: number;
};

const SEMVER_PATTERN =
	/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([a-zA-Z][0-9a-zA-Z-]*)\.(0|[1-9][0-9]*))?$/;

function parseSemver(raw: string): ParsedSemver | null {
	if (!raw || raw.length > 64 || raw.trim() !== raw) return null;
	const match = SEMVER_PATTERN.exec(raw);
	if (!match) return null;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	if (
		!Number.isSafeInteger(major) ||
		!Number.isSafeInteger(minor) ||
		!Number.isSafeInteger(patch)
	)
		return null;
	const channel = match[4];
	if (channel === undefined) return { major, minor, patch };
	const counter = Number(match[5]);
	if (!Number.isSafeInteger(counter)) return null;
	return { major, minor, patch, channel, counter };
}

function compareSemver(left: ParsedSemver, right: ParsedSemver): number {
	if (left.major !== right.major) return left.major - right.major;
	if (left.minor !== right.minor) return left.minor - right.minor;
	if (left.patch !== right.patch) return left.patch - right.patch;
	if (left.channel === undefined && right.channel === undefined) return 0;
	if (left.channel === undefined) return 1;
	if (right.channel === undefined) return -1;
	if (left.channel !== right.channel)
		return left.channel < right.channel ? -1 : 1;
	return (left.counter ?? 0) - (right.counter ?? 0);
}

/** Pure in-memory SemVer 2.0 client-version compatibility check. */
export class ClientVersionPolicy {
	private readonly server: ParsedSemver;
	constructor(
		readonly serverVersion: string = version,
		readonly maxLag: number = 2,
	) {
		const parsed = parseSemver(serverVersion);
		if (!parsed) throw new Error(`Invalid server version: ${serverVersion}`);
		if (!Number.isSafeInteger(maxLag) || maxLag < 0 || maxLag > 100)
			throw new Error(`Invalid max client version lag: ${maxLag}`);
		this.server = parsed;
	}

	assertSupported(rawHeader: string | null | undefined): void {
		if (rawHeader === null || rawHeader === undefined)
			throw new HttpError("CLIENT_VERSION_REQUIRED");
		const client = parseSemver(rawHeader);
		if (!client) throw new HttpError("CLIENT_VERSION_REQUIRED");
		if (rawHeader === this.serverVersion) return;
		if (
			client.major !== this.server.major ||
			compareSemver(client, this.server) > 0
		)
			throw new HttpError("CLIENT_VERSION_UNSUPPORTED");
		if (this.server.channel !== undefined) {
			if (
				client.minor !== this.server.minor ||
				client.patch !== this.server.patch ||
				client.channel !== this.server.channel ||
				client.counter === undefined ||
				this.server.counter === undefined ||
				client.counter > this.server.counter ||
				this.server.counter - client.counter > this.maxLag
			)
				throw new HttpError("CLIENT_VERSION_UNSUPPORTED");
			return;
		}
		if (client.channel !== undefined)
			throw new HttpError("CLIENT_VERSION_UNSUPPORTED");
		const distance =
			client.minor === this.server.minor
				? this.server.patch - client.patch
				: this.server.minor - client.minor + this.server.patch;
		if (distance > this.maxLag)
			throw new HttpError("CLIENT_VERSION_UNSUPPORTED");
	}
}
