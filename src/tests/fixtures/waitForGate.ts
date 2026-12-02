/** Surface an early failure or unexpected completion before a fixture gate opens. */
export async function waitForGate(
	ready: Promise<void>,
	work: Promise<unknown>,
) {
	await Promise.race([
		ready,
		work.then(() => {
			throw new Error("Fixture work finished before reaching its gate");
		}),
	]);
}
