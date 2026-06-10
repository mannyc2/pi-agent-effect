/**
 * Full platform independence: the entire pi harness — tools, shell exec, and
 * durable JSONL session transcripts — running on hand-rolled @effect/platform
 * services with NO Node platform layer:
 *
 *   - FileSystem  -> an in-memory Map (FileSystem.layerNoop + a partial impl)
 *   - Path        -> @effect/platform's pure POSIX Path.layer
 *   - CommandExecutor -> a synthetic executor that "runs" commands in-process
 *
 * Nothing below the layer-composition edge knows whether it's talking to a
 * disk, a Map, or a network service. This is the same shape you'd use for a
 * remote/sandboxed ExecutionEnv or a browser-hosted agent.
 *
 * Runs offline:  npx tsx examples/05-virtual-platform.ts
 */
import type { JsonlSessionRepoApi } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai";
import type * as Command from "@effect/platform/Command";
import * as CommandExecutor from "@effect/platform/CommandExecutor";
import * as PlatformError from "@effect/platform/Error";
import * as FileSystem from "@effect/platform/FileSystem";
import * as Path from "@effect/platform/Path";
import { Effect, Layer, Option, Schema, Sink, Stream } from "effect";
import { makeEffectTool, makeHarness, PiExecutionEnv, PiSessionRepo } from "../src/index.ts";

// ---------------------------------------------------------------------------
// 1. An in-memory FileSystem
// ---------------------------------------------------------------------------

const files = new Map<string, Uint8Array>();
const dirs = new Set<string>(["/"]);

const notFound = (method: string, path: string) =>
	new PlatformError.SystemError({ reason: "NotFound", module: "FileSystem", method, pathOrDescriptor: path });

const normalize = (path: string) => (path !== "/" && path.endsWith("/") ? path.slice(0, -1) : path);

const mkdirAll = (path: string) => {
	const parts = normalize(path).split("/").filter(Boolean);
	let current = "";
	for (const part of parts) {
		current += `/${part}`;
		dirs.add(current);
	}
};

const statInfo = (path: string): Option.Option<FileSystem.File.Info> => {
	const p = normalize(path);
	const type: FileSystem.File.Type | undefined = files.has(p) ? "File" : dirs.has(p) ? "Directory" : undefined;
	if (type === undefined) return Option.none();
	return Option.some({
		type,
		mtime: Option.some(new Date()),
		atime: Option.none(),
		birthtime: Option.none(),
		dev: 0,
		ino: Option.none(),
		mode: 0o644,
		nlink: Option.none(),
		uid: Option.none(),
		gid: Option.none(),
		rdev: Option.none(),
		size: FileSystem.Size(files.get(p)?.length ?? 0),
		blksize: Option.none(),
		blocks: Option.none(),
	});
};

const VirtualFs = FileSystem.layerNoop({
	stat: (path) =>
		Option.match(statInfo(path), {
			onNone: () => Effect.fail(notFound("stat", path)),
			onSome: Effect.succeed,
		}),
	readFile: (path) => {
		const data = files.get(normalize(path));
		return data === undefined ? Effect.fail(notFound("readFile", path)) : Effect.succeed(data);
	},
	makeDirectory: (path, options) =>
		Effect.sync(() => {
			if (options?.recursive) mkdirAll(path);
			else dirs.add(normalize(path));
		}),
	readDirectory: (path) => {
		const p = normalize(path);
		if (!dirs.has(p)) return Effect.fail(notFound("readDirectory", path));
		const prefix = p === "/" ? "/" : `${p}/`;
		const children = new Set<string>();
		for (const key of [...files.keys(), ...dirs]) {
			if (key !== p && key.startsWith(prefix)) children.add(key.slice(prefix.length).split("/")[0]!);
		}
		return Effect.succeed([...children]);
	},
	remove: (path, options) =>
		Effect.sync(() => {
			const p = normalize(path);
			files.delete(p);
			dirs.delete(p);
			if (options?.recursive) {
				for (const key of [...files.keys()]) if (key.startsWith(`${p}/`)) files.delete(key);
				for (const key of [...dirs]) if (key.startsWith(`${p}/`)) dirs.delete(key);
			}
		}),
	realPath: (path) =>
		Option.isSome(statInfo(path)) ? Effect.succeed(normalize(path)) : Effect.fail(notFound("realPath", path)),
	makeTempDirectory: (options) => {
		const dir = `/tmp/${options?.prefix ?? "tmp-"}${Math.random().toString(36).slice(2)}`;
		mkdirAll(dir);
		return Effect.succeed(dir);
	},
	exists: (path) => Effect.succeed(Option.isSome(statInfo(path))),
	// The adapter writes through open() so appends work uniformly; emulate just
	// the slice of File it uses (create/truncate-or-append + writeAll).
	open: (path, options) =>
		Effect.sync(() => {
			const p = normalize(path);
			if (options?.flag === "w" || !files.has(p)) files.set(p, new Uint8Array(0));
			return {
				writeAll: (data: Uint8Array) =>
					Effect.sync(() => {
						const existing = files.get(p) ?? new Uint8Array(0);
						const merged = new Uint8Array(existing.length + data.length);
						merged.set(existing);
						merged.set(data, existing.length);
						files.set(p, merged);
					}),
			} as unknown as FileSystem.File;
		}),
	// stream() backs readTextLines; serve the whole file as one chunk.
	stream: (path) => {
		const data = files.get(normalize(path));
		return data === undefined ? Stream.fail(notFound("stream", path)) : Stream.make(data);
	},
	readFileString: (path) => {
		const data = files.get(normalize(path));
		return data === undefined
			? Effect.fail(notFound("readFileString", path))
			: Effect.succeed(new TextDecoder().decode(data));
	},
});

// ---------------------------------------------------------------------------
// 2. A synthetic CommandExecutor: "shell" commands run against the virtual world
// ---------------------------------------------------------------------------

const interpret = (commandLine: string): { stdout: string; exitCode: number } => {
	if (commandLine.startsWith("uname")) return { stdout: "VirtualOS effect-platform 1.0\n", exitCode: 0 };
	if (commandLine.startsWith("ls ")) {
		const dir = normalize(commandLine.slice(3).trim());
		const prefix = dir === "/" ? "/" : `${dir}/`;
		const names = [...new Set([...files.keys(), ...dirs].filter((k) => k !== dir && k.startsWith(prefix)).map((k) => k.slice(prefix.length).split("/")[0]!))];
		return { stdout: `${names.join("\n")}\n`, exitCode: 0 };
	}
	return { stdout: `virtual shell: unknown command: ${commandLine}\n`, exitCode: 127 };
};

const VirtualExec = Layer.succeed(
	CommandExecutor.CommandExecutor,
	CommandExecutor.makeExecutor((command: Command.Command) =>
		Effect.sync(() => {
			// The adapter always spawns `<shell> -c <commandLine>`.
			const commandLine = command._tag === "StandardCommand" ? (command.args.at(-1) ?? "") : "";
			const result = interpret(commandLine);
			return {
				pid: CommandExecutor.ProcessId(1),
				exitCode: Effect.succeed(CommandExecutor.ExitCode(result.exitCode)),
				isRunning: Effect.succeed(false),
				kill: () => Effect.void,
				stdout: Stream.make(new TextEncoder().encode(result.stdout)),
				stderr: Stream.empty,
				stdin: Sink.drain,
			} as unknown as CommandExecutor.Process;
		}),
	),
);

// ---------------------------------------------------------------------------
// 3. The exact same agent app code as the Node examples — only the layers differ
// ---------------------------------------------------------------------------

const faux = registerFauxProvider({ models: [{ id: "faux-model" }] });
faux.setResponses([
	fauxAssistantMessage([fauxToolCall("run_command", { command: "uname -a" })]),
	(context) =>
		fauxAssistantMessage(`The virtual machine reports: ${JSON.stringify(context.messages.at(-1)?.content)}`),
]);

// /bin/bash must "exist" for shell discovery — in the virtual world, that's a Map entry.
files.set("/bin/bash", new TextEncoder().encode("#!virtual"));
mkdirAll("/bin");
mkdirAll("/app");

const VirtualPlatform = Layer.mergeAll(VirtualFs, Path.layer, VirtualExec);

const AppLayer = PiSessionRepo.layerJsonl("/app/sessions").pipe(
	Layer.provideMerge(PiExecutionEnv.layer({ cwd: "/app" })),
	Layer.provideMerge(VirtualPlatform),
);

const program = Effect.gen(function* () {
	const env = yield* PiExecutionEnv;

	const runCommand = yield* makeEffectTool({
		name: "run_command",
		label: "Run command",
		description: "Run a shell command",
		parameters: Schema.Struct({ command: Schema.String }),
		execute: (_id, params) =>
			Effect.gen(function* () {
				const result = yield* Effect.promise(() => env.exec(params.command));
				if (!result.ok) return yield* Effect.die(result.error);
				return {
					content: [{ type: "text" as const, text: result.value.stdout.trim() }],
					isError: false,
					details: undefined,
				};
			}),
	});

	const repo = (yield* PiSessionRepo) as JsonlSessionRepoApi;
	const session = yield* Effect.promise(() => repo.create({ cwd: "/app" }));
	const { prompt } = yield* makeHarness({
		session,
		model: faux.getModel(),
		tools: [runCommand],
		systemPrompt: "You operate a machine.",
		getApiKeyAndHeaders: async () => ({ apiKey: "faux" }),
	});

	const answer = yield* prompt("What OS is this machine running?");
	yield* Effect.log(`assistant: ${JSON.stringify(answer.content)}`);

	// Proof there is no disk involved: the JSONL transcript lives in the Map.
	const sessions = yield* Effect.promise(() => repo.list({ cwd: "/app" }));
	const transcript = yield* Effect.promise(() => env.readTextLines(sessions[0]!.path, { maxLines: 3 }));
	yield* Effect.log(`virtual files: ${[...files.keys()].join(", ")}`);
	if (transcript.ok) yield* Effect.log(`transcript head (from the Map): ${transcript.value[1]?.slice(0, 120)}...`);
});

await Effect.runPromise(program.pipe(Effect.provide(AppLayer), Effect.scoped));
faux.unregister();
