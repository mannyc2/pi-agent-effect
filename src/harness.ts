import {
	AgentHarness,
	AgentHarnessError,
	type AgentHarnessEvent,
	type AgentHarnessOptions,
	type Session,
	toError,
} from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { PiExecutionEnv } from "./services.ts";

export interface MakeHarnessOptions extends Omit<AgentHarnessOptions, "env" | "session"> {
	session: Session;
}

export interface PiHarness {
	/** The underlying pi harness, for full API access (hooks, queues, compaction, ...). */
	readonly harness: AgentHarness;
	/**
	 * Run one prompt turn. Effect interruption maps to `harness.abort()`, so timeouts,
	 * `Effect.race`, and structured concurrency work against the agent loop.
	 */
	readonly prompt: (
		text: string,
		options?: { images?: ImageContent[] },
	) => Effect.Effect<AssistantMessage, AgentHarnessError>;
	/** All harness events as a Stream. Backed by an unbounded buffer so the harness never blocks. */
	readonly events: Stream.Stream<AgentHarnessEvent>;
}

/**
 * Build an Effect-native facade over pi's `AgentHarness`, scoped to the current `Scope`.
 * The `ExecutionEnv` comes from the `PiExecutionEnv` service.
 */
export const makeHarness = (
	options: MakeHarnessOptions,
): Effect.Effect<PiHarness, never, PiExecutionEnv | Scope.Scope> =>
	Effect.gen(function* () {
		const env = yield* PiExecutionEnv;
		const harness = new AgentHarness({ ...options, env });

		const events = yield* Stream.callback<AgentHarnessEvent>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => harness.subscribe((event) => void Queue.offerUnsafe(queue, event))),
				(unsubscribe) => Effect.sync(unsubscribe),
			),
		).pipe(Stream.share({ capacity: "unbounded" }));

		yield* Effect.addFinalizer(() =>
			Effect.promise(async () => {
				await harness.abort().catch(() => undefined);
				await harness.waitForIdle().catch(() => undefined);
			}),
		);

		const prompt = (text: string, promptOptions?: { images?: ImageContent[] }) =>
			Effect.tryPromise({
				try: () => harness.prompt(text, promptOptions),
				catch: (error) =>
					error instanceof AgentHarnessError
						? error
						: new AgentHarnessError("unknown", toError(error).message, toError(error)),
			}).pipe(
				Effect.onInterrupt(() =>
					Effect.promise(async () => {
						await harness.abort().catch(() => undefined);
						await harness.waitForIdle().catch(() => undefined);
					}),
				),
			);

		return { harness, prompt, events };
	});
