/**
 * Durable JSONL sessions: transcripts persist across "restarts", and sessions
 * can be forked into branches.
 *
 * Everything flows through the Effect ExecutionEnv — JsonlSessionRepo only sees
 * pi's FileSystem interface, which this package implements on @effect/platform.
 *
 * Runs offline via pi-ai's faux provider:  npx tsx examples/03-session-persistence.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonlSessionRepoApi } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, Stream } from "effect";
import { makeHarness, PiExecutionEnv, PiSessionRepo } from "../src/index.ts";

const root = mkdtempSync(join(tmpdir(), "pi-effect-example-"));

const faux = registerFauxProvider({ models: [{ id: "faux-model" }] });
faux.setResponses([
	fauxAssistantMessage("Noted: your favorite color is teal."),
	(context) => {
		// The second "process" only knows this if the transcript was reloaded.
		const transcript = JSON.stringify(context.messages);
		return fauxAssistantMessage(
			transcript.includes("teal") ? "You told me earlier: teal." : "I have no idea — context was lost!",
		);
	},
]);

const AppLayer = PiSessionRepo.layerJsonl(join(root, "sessions")).pipe(
	Layer.provideMerge(PiExecutionEnv.layer({ cwd: root })),
	Layer.provideMerge(NodeServices.layer),
);

const harnessFor = (session: Awaited<ReturnType<JsonlSessionRepoApi["open"]>>) =>
	makeHarness({
		session,
		model: faux.getModel(),
		systemPrompt: "Remember what the user tells you.",
		getApiKeyAndHeaders: async () => ({ apiKey: "faux" }),
	});

// --- Process 1: create a session and have a conversation -------------------
const firstRun = Effect.gen(function* () {
	const repo = (yield* PiSessionRepo) as JsonlSessionRepoApi;
	const session = yield* Effect.promise(() => repo.create({ cwd: root }));
	const { prompt } = yield* harnessFor(session);
	const answer = yield* prompt("My favorite color is teal. Remember that.");
	yield* Effect.log(`run 1: ${JSON.stringify(answer.content)}`);
	return yield* Effect.promise(() => session.getMetadata());
});

// --- Process 2: rediscover the session from disk and continue ---------------
const secondRun = Effect.gen(function* () {
	const repo = (yield* PiSessionRepo) as JsonlSessionRepoApi;

	// No state carried over in memory: list sessions from the JSONL store.
	const sessions = yield* Effect.promise(() => repo.list({ cwd: root }));
	yield* Effect.log(`found ${sessions.length} persisted session(s); transcript at ${sessions[0]!.path}`);

	const session = yield* Effect.promise(() => repo.open(sessions[0]!));
	const entries = yield* Effect.promise(() => session.getEntries());
	yield* Effect.log(`reconstructed entry types: ${entries.map((entry) => entry.type).join(", ")}`);

	const { prompt } = yield* harnessFor(session);
	const answer = yield* prompt("What is my favorite color?");
	yield* Effect.log(`run 2: ${JSON.stringify(answer.content)}`);
	return sessions[0]!;
});

// --- Forking: branch the tree without touching the original -----------------
const forkRun = (metadata: Awaited<ReturnType<JsonlSessionRepoApi["list"]>>[number]) =>
	Effect.gen(function* () {
		const repo = (yield* PiSessionRepo) as JsonlSessionRepoApi;
		const fork = yield* Effect.promise(() => repo.fork(metadata, { cwd: root }));
		const forkMetadata = yield* Effect.promise(() => fork.getMetadata());
		yield* Effect.log(`forked ${metadata.id} -> ${forkMetadata.id} (parent: ${forkMetadata.parentSessionPath})`);
		const all = yield* Effect.promise(() => repo.list({ cwd: root }));
		yield* Effect.log(`sessions on disk now: ${all.length}`);
	});

const program = Effect.gen(function* () {
	yield* Effect.scoped(firstRun);
	const metadata = yield* Effect.scoped(secondRun);
	yield* forkRun(metadata);

	// Peek at the raw JSONL through the execution env, then clean up.
	const env = yield* PiExecutionEnv;
	const lines = yield* Effect.promise(() => env.readTextLines(metadata.path, { maxLines: 2 }));
	if (lines.ok) yield* Effect.log(`raw JSONL head: ${lines.value[0]?.slice(0, 100)}...`);
	yield* Effect.promise(() => env.remove(root, { recursive: true, force: true }));
});

await Effect.runPromise(program.pipe(Effect.provide(AppLayer), Effect.scoped));
faux.unregister();
