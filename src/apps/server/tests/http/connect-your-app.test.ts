import { expect, spyOn, test } from "bun:test";
import { command } from "../../scripts/command";
import { RuntimeContract } from "../fixtures/RuntimeContract";
import { TestHttp } from "../fixtures/TestHttp";

test("the standalone app grants, denies and reports an outage with distinct exits", async () => {
	const http = new TestHttp();
	await http.start();
	const origin = http.app.server!.url;
	const client = new RuntimeContract(origin, http.master);
	const check = (licence: string) =>
		command(
			[
				process.execPath,
				"--no-env-file",
				"src/apps/server/examples/check-licence.mjs",
			],
			{
				env: { ...Bun.env, KEYZORI_URL: origin.href, KEYZORI_LICENCE: licence },
				timeoutMs: 8000,
				allowFailure: true,
			},
		);
	try {
		const licence = await client.data("/licenses", "POST", {});
		expect(typeof licence.credential).toBe("string");
		const credential = String(licence.credential);
		await client.envelope("/licenses/enable", "POST", { ids: [licence.id] });
		const transactions = spyOn(http.services.database, "transaction");
		try {
			expect(await check(credential)).toMatchObject({
				code: 0,
				output: "Access granted",
			});
			// Direct IPv4 traffic needs at most admission settings and the licence decision.
			expect(transactions.mock.calls.length).toBeLessThanOrEqual(2);
		} finally {
			transactions.mockRestore();
		}
		await client.envelope("/licenses/disable", "POST", { ids: [licence.id] });
		expect(await check(credential)).toMatchObject({
			code: 1,
			output: "Access denied",
		});
	} finally {
		await http.stop();
	}
	expect(await check("unreachable")).toMatchObject({ code: 2 });
});
