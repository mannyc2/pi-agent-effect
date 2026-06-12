/**
 * Structured interruption: Effect timeouts/races map to `harness.abort()`.
 *
 * The faux provider streams slowly (tokensPerSecond) so the timeout fires
 * mid-stream. After the abort, the harness is idle again and accepts the
 * next prompt — plus a queued `followUp` for when the agent would stop.
 *
 * Runs offline:  npx tsx examples/04-interruption.ts
 */
import type { JsonlSessionCreateOptions } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai";
import { NodeServices } from "@effect/platform-node";
import { Effect, Fiber, Layer, Option } from "effect";
import { makeHarness, PiExecutionEnv, PiSessionRepo } from "../src/index.ts";

const faux = registerFauxProvider({
	models: [{ id: "faux-model" }],
	tokensPerSecond: 20, // slow enough that the timeout interrupts mid-stream
});
faux.setResponses([
	fauxAssistantMessage(
		"This is a very long and slow answer. ".repeat(50), // ~constantly streaming
	),
	fauxAssistantMessage("Quick answer, well within the deadline."),
	fauxAssistantMessage("Short version again."),
	fauxAssistantMessage("And here is the follow-up you queued."),
]);

const AppLayer = PiSessionRepo.layerMemory.pipe(
	Layer.merge(PiExecutionEnv.layer({ cwd: process.cwd() })),
	Layer.provideMerge(NodeServices.layer),
);

const program = Effect.gen(function* () {
	const repo = yield* PiSessionRepo;
	const createOptions: JsonlSessionCreateOptions = { cwd: process.cwd() };
	const session = yield* Effect.promise(() => repo.create(createOptions));
	const { harness, prompt } = yield* makeHarness({
		session,
		model: faux.getModel(),
		systemPrompt: "Answer questions.",
		getApiKeyAndHeaders: async () => ({ apiKey: "faux" }),
	});

	// 1. A turn that exceeds its deadline: Effect.timeoutOption interrupts the
	//    prompt fiber, which the facade translates into harness.abort().
	const slow = yield* prompt("Tell me everything, slowly.").pipe(Effect.timeoutOption("500 millis"));
	yield* Effect.log(Option.isNone(slow) ? "turn 1: timed out and aborted cleanly" : "turn 1: finished (unexpected)");

	// 2. The harness is idle again — structured interruption didn't wedge it.
	const fast = yield* prompt("Give me the short version.");
	yield* Effect.log(`turn 2: ${JSON.stringify(fast.content)}`);

	// 3. Queue work for "when the agent would otherwise stop": followUp is a
	//    mid-turn operation, so queue it while a prompt is in flight — it then
	//    runs as a continuation turn instead of the agent stopping.
	const fiber = yield* prompt("Give me the short version again.").pipe(Effect.forkChild);
	yield* Effect.sleep("50 millis");
	yield* Effect.promise(() => harness.followUp("One more thing, please."));
	yield* Fiber.join(fiber);
	yield* Effect.promise(() => harness.waitForIdle());
	const entries = yield* Effect.promise(() => session.getEntries());
	const lastMessage = entries.filter((entry) => entry.type === "message").at(-1);
	yield* Effect.log(`follow-up turn persisted: ${JSON.stringify(lastMessage)}`);
});

await Effect.runPromise(program.pipe(Effect.provide(AppLayer), Effect.scoped));
faux.unregister();
