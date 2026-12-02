import { expect, test } from "bun:test";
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
			[process.execPath, "--no-env-file", "src/examples/check-licence.mjs"],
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
		expect(await check(credential)).toMatchObject({
			code: 0,
			output: "Access granted",
		});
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
