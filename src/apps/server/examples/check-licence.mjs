const apiKey = process.env.KEYZORI_API_KEY;
if (!apiKey) throw new Error("Set KEYZORI_API_KEY to your backend API key.");
const licence = process.env.KEYZORI_LICENCE;
if (!licence) throw new Error("Set KEYZORI_LICENCE to your test licence.");
const expectedGroupId = process.env.KEYZORI_GROUP_ID || null;
const clientVersion = process.env.KEYZORI_CLIENT_VERSION ?? "3.0.0-beta.6"; // x-release-please-version

try {
	const base = process.env.KEYZORI_URL ?? "http://127.0.0.1:6284";
	const response = await fetch(new URL("/validate", base), {
		method: "POST",
		headers: {
			Authorization: `Bearer ${apiKey}`,
			"Content-Type": "application/json",
			"X-Keyzori-Client-Version": clientVersion,
		},
		body: JSON.stringify({ license: licence, expectedGroupId }),
		redirect: "error",
		signal: AbortSignal.timeout(5000),
	});
	if (!response.ok) throw new Error("Validation request failed");
	const result = await response.json();
	if (result?.ok !== true || typeof result.data?.valid !== "boolean") {
		throw new Error("Unexpected validation response");
	}
	console.log(result.data.valid ? "Access granted" : "Access denied");
	process.exitCode = result.data.valid ? 0 : 1;
} catch {
	console.error("Keyzori unavailable. Try again shortly.");
	process.exitCode = 2;
}
