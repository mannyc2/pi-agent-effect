/**
 * Basic agent: harness facade + an Effect-defined tool + the event stream.
 *
 * Uses pi-ai's faux provider so it runs fully offline:
 *   node --experimental-strip-types examples/01-basic-agent.ts
 */
import type { JsonlSessionCreateOptions } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai";
import { NodeServices } from "@effect/platform-node";
import { Clock, Effect, Layer, Schema, Stream } from "effect";
import { makeEffectTool, makeHarness, PiExecutionEnv, PiSessionRepo } from "../src/index.ts";

// Script the "model": first turn calls the tool, second turn answers with its result.
const faux = registerFauxProvider({ models: [{ id: "faux-model" }] });
faux.setResponses([
	fauxAssistantMessage([fauxToolCall("current_time", {})]),
	(context) => {
		const lastResult = JSON.stringify(context.messages.at(-1)?.content);
		return fauxAssistantMessage(`According to the tool, the time payload was: ${lastResult}`);
	},
]);

const AppLayer = PiSessionRepo.layerMemory.pipe(
	Layer.merge(PiExecutionEnv.layer({ cwd: process.cwd() })),
	Layer.provideMerge(NodeServices.layer),
);

const program = Effect.gen(function* () {
	// An AgentTool whose implementation is an Effect: it can use any service in
	// the ambient runtime (here, Effect's Clock) and is interrupted by the
	// tool-call AbortSignal.
	const currentTime = yield* makeEffectTool({
		name: "current_time",
		label: "Current time",
		description: "Returns the current time in milliseconds since the epoch",
		parameters: Schema.Struct({}),
		execute: () =>
			Effect.gen(function* () {
				const millis = yield* Clock.currentTimeMillis;
				return { content: [{ type: "text" as const, text: String(millis) }], isError: false, details: undefined };
			}),
	});

	const repo = yield* PiSessionRepo;
	const createOptions: JsonlSessionCreateOptions = { cwd: process.cwd() };
	const session = yield* Effect.promise(() => repo.create(createOptions));

	const { prompt, events } = yield* makeHarness({
		session,
		model: faux.getModel(),
		tools: [currentTime],
		systemPrompt: "You are a helpful assistant.",
		getApiKeyAndHeaders: async () => ({ apiKey: "faux" }),
	});

	// All harness + agent events as a Stream, consumed on a background fiber.
	yield* events.pipe(
		Stream.filter((event) => ["tool_call", "tool_result", "settled"].includes(event.type)),
		Stream.runForEach((event) => Effect.log(`event: ${event.type}`)),
		Effect.forkScoped,
	);

	const answer = yield* prompt("What time is it?");
	yield* Effect.log(`assistant: ${JSON.stringify(answer.content)}`);
});

await Effect.runPromise(program.pipe(Effect.provide(AppLayer), Effect.scoped));
faux.unregister();
