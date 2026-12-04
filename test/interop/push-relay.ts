/** A stand-in push relay for the interop check: records each request body, answers 200. */
const [port, file] = [Number(process.argv[2]), process.argv[3]];
Bun.serve({
	port,
	hostname: "127.0.0.1",
	async fetch(req) {
		const body = await req.text();
		await Bun.write(file, `${(await Bun.file(file).exists()) ? await Bun.file(file).text() : ""}${body}\n`);
		return Response.json({ ok: true });
	},
});
console.log(`push relay on ${port}`);
