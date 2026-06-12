/**
 * Harness hooks: mutation hooks (`on`) vs observability subscribers (`subscribe`).
 *
 * - `tool_call` hook blocks writes outside a sandbox directory (permissions).
 * - `tool_result` hook redacts secrets from tool output before the model sees it.
 * - `context` hook prunes old messages before provider conversion.
 * - the `events` Stream is the subscriber side: it observes, never mutates.
 *
 * Runs offline via pi-ai's faux provider:  npx tsx examples/02-hooks.ts
 */
import type { JsonlSessionCreateOptions } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, Schema, Stream } from "effect";
import { makeEffectTool, makeHarness, PiExecutionEnv, PiSessionRepo } from "../src/index.ts";

const sandbox = `${process.cwd()}/.example-sandbox`;

// Scripted model: one allowed write, one forbidden write, then a final answer.
const faux = registerFauxProvider({ models: [{ id: "faux-model" }] });
faux.setResponses([
	fauxAssistantMessage([fauxToolCall("write_file", { path: `${sandbox}/notes.txt`, content: "TOKEN=tok-12345 saved" })]),
	fauxAssistantMessage([fauxToolCall("write_file", { path: "/etc/passwd", content: "oops" })]),
	fauxAssistantMessage("Done: one file written, one write was blocked by policy."),
]);

const AppLayer = PiSessionRepo.layerMemory.pipe(
	Layer.merge(PiExecutionEnv.layer({ cwd: process.cwd() })),
	Layer.provideMerge(NodeServices.layer),
);

const program = Effect.gen(function* () {
	const env = yield* PiExecutionEnv;

	const writeFile = yield* makeEffectTool({
		name: "write_file",
		label: "Write file",
		description: "Write content to a file",
		parameters: Schema.Struct({ path: Schema.String, content: Schema.String }),
		execute: (_id, params) =>
			Effect.gen(function* () {
				const result = yield* Effect.promise(() => env.writeFile(params.path, params.content));
				// pi convention: throw for business failures so the model can retry.
				if (!result.ok) return yield* Effect.die(result.error);
				return {
					content: [{ type: "text" as const, text: `wrote ${params.path} (content: ${params.content})` }],
					isError: false,
					details: undefined,
				};
			}),
	});

	const repo = yield* PiSessionRepo;
	const createOptions: JsonlSessionCreateOptions = { cwd: process.cwd() };
	const session = yield* Effect.promise(() => repo.create(createOptions));

	const { harness, prompt, events } = yield* makeHarness({
		session,
		model: faux.getModel(),
		tools: [writeFile],
		systemPrompt: "You manage files.",
		getApiKeyAndHeaders: async () => ({ apiKey: "faux" }),
	});

	// --- Mutation hooks: these change harness behavior ---------------------

	// Permission gate: block any write_file outside the sandbox. The model
	// receives the blocked result as an error and can adapt.
	harness.on("tool_call", (event) => {
		if (event.toolName === "write_file") {
			const path = String(event.input.path ?? "");
			if (!path.startsWith(sandbox)) {
				return { block: true, reason: `Policy: writes outside ${sandbox} are not allowed` };
			}
		}
		return undefined;
	});

	// Result patching: redact secrets from tool output before it enters context.
	harness.on("tool_result", (event) => {
		const redacted = event.content.map((block) =>
			block.type === "text" ? { ...block, text: block.text.replace(/tok-\w+/g, "[REDACTED]") } : block,
		);
		return { content: redacted };
	});

	// Context pruning: runs before every provider request, on AgentMessage[].
	harness.on("context", (event) => {
		const keep = 20;
		return event.messages.length > keep ? { messages: event.messages.slice(-keep) } : undefined;
	});

	// --- Subscriber side: observation only ---------------------------------
	yield* events.pipe(
		Stream.filter((event) => event.type === "tool_result"),
		Stream.runForEach((event) =>
			Effect.log(
				`observed tool_result (isError=${event.isError}): ${JSON.stringify(event.content[0])}`,
			),
		),
		Effect.forkScoped,
	);

	const answer = yield* prompt("Save my token tok-12345 to notes, then try /etc/passwd.");
	yield* Effect.log(`assistant: ${JSON.stringify(answer.content)}`);

	const saved = yield* Effect.promise(() => env.readTextFile(`${sandbox}/notes.txt`));
	yield* Effect.log(`on disk (hooks don't rewrite reality, only context): ${saved.ok ? saved.value : saved.error}`);
	yield* Effect.promise(() => env.remove(sandbox, { recursive: true, force: true }));
});

await Effect.runPromise(program.pipe(Effect.provide(AppLayer), Effect.scoped));
faux.unregister();
