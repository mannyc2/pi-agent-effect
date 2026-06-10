import {
	type ExecutionEnv,
	InMemorySessionRepo,
	JsonlSessionRepo,
	type JsonlSessionRepoApi,
	type SessionCreateOptions,
	type SessionMetadata,
	type SessionRepo,
} from "@earendil-works/pi-agent-core";
import type * as CommandExecutor from "@effect/platform/CommandExecutor"
import type * as FileSystem from "@effect/platform/FileSystem";
import type * as Path from "@effect/platform/Path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { makeExecutionEnv, type MakeExecutionEnvOptions } from "./execution-env.ts";

/**
 * The pi `ExecutionEnv` as an Effect service. Provide it with `PiExecutionEnv.layer(options)`
 * composed over a platform layer (e.g. `NodeContext.layer`) at the app edge.
 */
export class PiExecutionEnv extends Context.Tag("pi-agent-effect/ExecutionEnv")<PiExecutionEnv, ExecutionEnv>() {
	static layer = (
		options: MakeExecutionEnvOptions,
	): Layer.Layer<PiExecutionEnv, never, FileSystem.FileSystem | Path.Path | CommandExecutor.CommandExecutor> =>
		Layer.scoped(
			PiExecutionEnv,
			Effect.acquireRelease(makeExecutionEnv(options), (env) =>
				Effect.promise(async () => {
					await env.cleanup();
				}),
			),
		);
}

/** A pi session repository as an Effect service. */
export class PiSessionRepo extends Context.Tag("pi-agent-effect/SessionRepo")<
	PiSessionRepo,
	SessionRepo<SessionMetadata, SessionCreateOptions, unknown>
>() {
	/** JSONL sessions stored under `sessionsRoot`, using the `PiExecutionEnv` filesystem. */
	static layerJsonl = (sessionsRoot: string): Layer.Layer<PiSessionRepo, never, PiExecutionEnv> =>
		Layer.effect(
			PiSessionRepo,
			Effect.map(PiExecutionEnv, (env): JsonlSessionRepoApi => new JsonlSessionRepo({ fs: env, sessionsRoot })),
		);

	/** Ephemeral in-memory sessions (tests, one-shot runs). */
	static layerMemory: Layer.Layer<PiSessionRepo> = Layer.sync(PiSessionRepo, () => new InMemorySessionRepo());
}
