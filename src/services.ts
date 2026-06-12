import {
	type ExecutionEnv,
	InMemorySessionRepo,
	JsonlSessionRepo,
	type JsonlSessionRepoApi,
	type SessionCreateOptions,
	type SessionMetadata,
	type SessionRepo,
} from "@earendil-works/pi-agent-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { makeExecutionEnv, type MakeExecutionEnvOptions } from "./execution-env.ts";

/**
 * The pi `ExecutionEnv` as an Effect service. Provide it with `PiExecutionEnv.layer(options)`
 * composed over a platform layer (e.g. `NodeServices.layer`) at the app edge.
 */
export class PiExecutionEnv extends Context.Service<PiExecutionEnv, ExecutionEnv>()("pi-agent-effect/ExecutionEnv") {
	static layer = (
		options: MakeExecutionEnvOptions,
	): Layer.Layer<
		PiExecutionEnv,
		never,
		FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
	> =>
		Layer.effect(
			PiExecutionEnv,
			Effect.acquireRelease(makeExecutionEnv(options), (env) =>
				Effect.promise(async () => {
					await env.cleanup();
				}),
			),
		);
}

/** A pi session repository as an Effect service. */
export class PiSessionRepo extends Context.Service<
	PiSessionRepo,
	SessionRepo<SessionMetadata, SessionCreateOptions, unknown>
>()("pi-agent-effect/SessionRepo") {
	/** JSONL sessions stored under `sessionsRoot`, using the `PiExecutionEnv` filesystem. */
	static layerJsonl = (sessionsRoot: string): Layer.Layer<PiSessionRepo, never, PiExecutionEnv> =>
		Layer.effect(
			PiSessionRepo,
			Effect.map(PiExecutionEnv, (env): JsonlSessionRepoApi => new JsonlSessionRepo({ fs: env, sessionsRoot })),
		);

	/** Ephemeral in-memory sessions (tests, one-shot runs). */
	static layerMemory: Layer.Layer<PiSessionRepo> = Layer.sync(PiSessionRepo, () => new InMemorySessionRepo());
}
