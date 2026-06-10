import { err, ok, type Result } from "@earendil-works/pi-agent-core";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

/** Lift a pi `Result` into an Effect that fails with the result's error. */
export function resultToEffect<A, E>(result: Result<A, E>): Effect.Effect<A, E> {
	return result.ok ? Effect.succeed(result.value) : Effect.fail(result.error);
}

/** Run a pi `Result`-returning Promise as an Effect failing with the typed error. */
export function fromResultPromise<A, E>(run: (signal: AbortSignal) => Promise<Result<A, E>>): Effect.Effect<A, E> {
	return Effect.flatMap(
		Effect.promise((signal) => run(signal)),
		resultToEffect,
	);
}

/**
 * Convert an Effect into one that always succeeds with a pi `Result`.
 * Typed failures, defects, and interruption all flow through `onCause` —
 * preserving the never-throw invariant pi's `FileSystem`/`Shell` interfaces require.
 */
export function effectToResult<A, E, E2>(
	effect: Effect.Effect<A, E>,
	onCause: (cause: Cause.Cause<E>) => E2,
): Effect.Effect<Result<A, E2>> {
	return Effect.map(
		Effect.exit(effect),
		(exit): Result<A, E2> => (Exit.isSuccess(exit) ? ok(exit.value) : err(onCause(exit.cause))),
	);
}
