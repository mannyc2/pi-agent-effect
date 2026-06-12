import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonlSessionRepoApi } from "@earendil-works/pi-agent-core";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { PiExecutionEnv, PiSessionRepo } from "../src/services.ts";
import { makeEffectTool } from "../src/tools.ts";

describe("services & layers", () => {
	it("provides a working JSONL session repo over the Effect execution env", async () => {
		const root = mkdtempSync(join(tmpdir(), "effect-sessions-"));
		const layer = PiSessionRepo.layerJsonl(join(root, "sessions")).pipe(
			Layer.provideMerge(PiExecutionEnv.layer({ cwd: root })),
			Layer.provide(NodeServices.layer),
		);

		const program = Effect.gen(function* () {
			const repo = (yield* PiSessionRepo) as JsonlSessionRepoApi;
			const session = yield* Effect.promise(() => repo.create({ cwd: root }));
			yield* Effect.promise(() =>
				session.appendMessage({ role: "user", content: "hello", timestamp: new Date().toISOString() } as never),
			);
			const metadata = yield* Effect.promise(() => session.getMetadata());
			const listed = yield* Effect.promise(() => repo.list({ cwd: root }));
			return { metadata, listed };
		});

		const { metadata, listed } = await Effect.runPromise(program.pipe(Effect.provide(layer), Effect.scoped));
		expect(listed).toHaveLength(1);
		expect(listed[0]!.id).toBe(metadata.id);
	});
});

describe("makeEffectTool", () => {
	const params = Schema.Struct({ name: Schema.String });

	it("runs the Effect implementation with captured services", async () => {
		const tool = await Effect.runPromise(
			makeEffectTool({
				name: "greet",
				label: "Greet",
				description: "greet",
				parameters: params,
				execute: (_id, p) =>
					Effect.succeed({ content: [{ type: "text" as const, text: `hi ${p.name}` }], isError: false, details: undefined }),
			}),
		);
		const result = await tool.execute("call-1", { name: "pi" });
		expect(result.content).toEqual([{ type: "text", text: "hi pi" }]);
	});

	it("interrupts the tool fiber via the AbortSignal", async () => {
		const tool = await Effect.runPromise(
			makeEffectTool({
				name: "slow",
				label: "Slow",
				description: "slow",
				parameters: params,
				execute: () => Effect.never,
			}),
		);
		const controller = new AbortController();
		const promise = tool.execute("call-2", { name: "x" }, controller.signal);
		controller.abort();
		await expect(promise).rejects.toBeDefined();
	});
});
