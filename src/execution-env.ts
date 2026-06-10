import {
	err,
	type ExecutionEnv,
	type ExecutionEnvExecOptions,
	ExecutionError,
	FileError,
	type FileInfo,
	type FileKind,
	ok,
	type Result,
	toError,
} from "@earendil-works/pi-agent-core";
import * as Command from "@effect/platform/Command";
import * as CommandExecutor from "@effect/platform/CommandExecutor";
import * as FileSystem from "@effect/platform/FileSystem";
import type * as File from "@effect/platform/FileSystem";
import * as Path from "@effect/platform/Path";
import * as Cause from "effect/Cause";
import * as Chunk from "effect/Chunk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Stream from "effect/Stream";
import { causeToExecutionError, causeToFileError, toFileError } from "./errors.ts";

/** Optional lstat-like capability for platforms that can report symlinks (see README symlink caveat). */
export type LstatCapability = (
	path: string,
) => Promise<{ kind: FileKind; size: number; mtimeMs: number } | undefined>;

export interface MakeExecutionEnvOptions {
	/** Working directory used to resolve relative paths and as the default exec cwd. */
	cwd: string;
	/** Override shell binary used by `exec`. Defaults to bash discovery (`/bin/bash`, PATH probe, `sh` fallback). */
	shellPath?: string;
	/** Base environment variables for `exec` commands, merged under per-call `env` overrides. */
	shellEnv?: Record<string, string>;
	/**
	 * Optional lstat capability. `@effect/platform`'s FileSystem `stat` follows symlinks, so without
	 * this override `fileInfo`/`listDir` report a symlink's target kind and never `"symlink"`.
	 */
	lstat?: LstatCapability;
}

type RunEffect = <A>(effect: Effect.Effect<A>, signal?: AbortSignal) => Promise<A>;

/**
 * Build a pi `ExecutionEnv` backed by `@effect/platform` services.
 *
 * The returned object satisfies pi's Promise-based interface; each method runs an Effect through
 * the ambient runtime captured at construction, forwarding per-call AbortSignals as fiber
 * interruption. Methods never throw or reject — all failures are encoded as `Result` errors.
 */
export const makeExecutionEnv = (
	options: MakeExecutionEnvOptions,
): Effect.Effect<ExecutionEnv, never, FileSystem.FileSystem | Path.Path | CommandExecutor.CommandExecutor> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const executor = yield* CommandExecutor.CommandExecutor;
		const runtime = yield* Effect.runtime<never>();
		const run: RunEffect = (effect, signal) => Runtime.runPromise(runtime)(effect, { signal });
		return new EffectExecutionEnv(run, fs, path, executor, options);
	});

function fileKindFromType(type: File.File.Type): FileKind | undefined {
	switch (type) {
		case "File":
			return "file";
		case "Directory":
			return "directory";
		case "SymbolicLink":
			return "symlink";
		default:
			return undefined;
	}
}

function basename(p: string): string {
	return p.replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? p;
}

class CallbackError {
	readonly _tag = "CallbackError";
	constructor(readonly error: ExecutionError) {}
}

class EffectExecutionEnv implements ExecutionEnv {
	cwd: string;

	constructor(
		private readonly runEffect: RunEffect,
		private readonly fs: FileSystem.FileSystem,
		private readonly path: Path.Path,
		private readonly executor: CommandExecutor.CommandExecutor,
		private readonly options: MakeExecutionEnvOptions,
	) {
		this.cwd = options.cwd;
	}

	private resolvePath(p: string): string {
		return this.path.isAbsolute(p) ? p : this.path.resolve(this.cwd, p);
	}

	/** Run a fallible effect, encoding every failure mode (typed, defect, interruption) as a Result. */
	private async runFile<A>(
		effect: Effect.Effect<A, unknown>,
		resolved: string | undefined,
		abortSignal?: AbortSignal,
	): Promise<Result<A, FileError>> {
		if (abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
		const safe = effect.pipe(
			Effect.map((value) => ok<A, FileError>(value)),
			Effect.catchAllCause((cause) => Effect.succeed(err<A, FileError>(causeToFileError(cause, resolved)))),
		);
		try {
			return await this.runEffect(safe, abortSignal);
		} catch (error) {
			// runPromise rejects on external interruption (AbortSignal) — never on typed failures.
			if (abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
			return err(toFileError(error, resolved));
		}
	}

	async absolutePath(p: string): Promise<Result<string, FileError>> {
		try {
			return ok(this.resolvePath(p));
		} catch (error) {
			return err(toFileError(error, p));
		}
	}

	async joinPath(parts: string[]): Promise<Result<string, FileError>> {
		try {
			return ok(this.path.join(...parts));
		} catch (error) {
			return err(toFileError(error));
		}
	}

	async readTextFile(p: string, abortSignal?: AbortSignal): Promise<Result<string, FileError>> {
		const resolved = this.resolvePath(p);
		return this.runFile(this.fs.readFileString(resolved, "utf8"), resolved, abortSignal);
	}

	async readTextLines(
		p: string,
		options?: { maxLines?: number; abortSignal?: AbortSignal },
	): Promise<Result<string[], FileError>> {
		const resolved = this.resolvePath(p);
		if (options?.maxLines !== undefined && options.maxLines <= 0) {
			return options.abortSignal?.aborted ? err(new FileError("aborted", "aborted", resolved)) : ok([]);
		}
		let lines = this.fs.stream(resolved).pipe(Stream.decodeText("utf8"), Stream.splitLines);
		if (options?.maxLines !== undefined) lines = lines.pipe(Stream.take(options.maxLines));
		return this.runFile(
			Stream.runCollect(lines).pipe(Effect.map((chunk) => Chunk.toReadonlyArray(chunk) as string[])),
			resolved,
			options?.abortSignal,
		);
	}

	async readBinaryFile(p: string, abortSignal?: AbortSignal): Promise<Result<Uint8Array, FileError>> {
		const resolved = this.resolvePath(p);
		return this.runFile(this.fs.readFile(resolved), resolved, abortSignal);
	}

	private writeEffect(resolved: string, content: string | Uint8Array, flag: "w" | "a") {
		const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
		return this.fs.makeDirectory(this.path.dirname(resolved), { recursive: true }).pipe(
			Effect.andThen(
				Effect.scoped(
					Effect.gen(
						function* (this: EffectExecutionEnv) {
							// opening alone creates/truncates; writeAll rejects zero-byte writes with WriteZero
							const file = yield* this.fs.open(resolved, { flag });
							if (data.length > 0) yield* file.writeAll(data);
						}.bind(this),
					),
				),
			),
			Effect.asVoid,
		);
	}

	async writeFile(p: string, content: string | Uint8Array, abortSignal?: AbortSignal): Promise<Result<void, FileError>> {
		const resolved = this.resolvePath(p);
		return this.runFile(this.writeEffect(resolved, content, "w"), resolved, abortSignal);
	}

	async appendFile(
		p: string,
		content: string | Uint8Array,
		abortSignal?: AbortSignal,
	): Promise<Result<void, FileError>> {
		const resolved = this.resolvePath(p);
		return this.runFile(this.writeEffect(resolved, content, "a"), resolved, abortSignal);
	}

	private fileInfoEffect(resolved: string): Effect.Effect<FileInfo, FileError | unknown> {
		const fromLstat = this.options.lstat;
		const statInfo = this.fs.stat(resolved).pipe(
			Effect.flatMap((info) => {
				const kind = fileKindFromType(info.type);
				if (kind === undefined)
					return Effect.fail(new FileError("invalid", "Unsupported file type", resolved));
				return Effect.succeed<FileInfo>({
					name: basename(resolved),
					path: resolved,
					kind,
					size: Number(info.size),
					mtimeMs: Option.match(info.mtime, { onNone: () => 0, onSome: (d) => d.getTime() }),
				});
			}),
		);
		if (fromLstat === undefined) return statInfo;
		return Effect.promise(() => fromLstat(resolved)).pipe(
			Effect.flatMap((info) =>
				info === undefined
					? statInfo
					: Effect.succeed<FileInfo>({
							name: basename(resolved),
							path: resolved,
							kind: info.kind,
							size: info.size,
							mtimeMs: info.mtimeMs,
						}),
			),
		);
	}

	async fileInfo(p: string, abortSignal?: AbortSignal): Promise<Result<FileInfo, FileError>> {
		const resolved = this.resolvePath(p);
		return this.runFile(this.fileInfoEffect(resolved), resolved, abortSignal);
	}

	async listDir(p: string, abortSignal?: AbortSignal): Promise<Result<FileInfo[], FileError>> {
		const resolved = this.resolvePath(p);
		const self = this;
		const effect = Effect.gen(function* () {
			// readDirectory succeeds on files on some platforms; stat first to mirror pi's not_directory error.
			const info = yield* self.fs.stat(resolved);
			if (info.type !== "Directory" && info.type !== "SymbolicLink") {
				return yield* Effect.fail(new FileError("not_directory", `Not a directory: ${resolved}`, resolved));
			}
			const names = yield* self.fs.readDirectory(resolved);
			const infos: FileInfo[] = [];
			for (const name of names) {
				const entryPath = self.path.resolve(resolved, name);
				const entry = yield* Effect.either(self.fileInfoEffect(entryPath));
				// Unsupported entry kinds are skipped, matching pi; real failures propagate.
				if (entry._tag === "Right") {
					infos.push(entry.right);
				} else if (!(entry.left instanceof FileError && entry.left.code === "invalid")) {
					return yield* Effect.fail(entry.left);
				}
			}
			return infos;
		});
		return this.runFile(effect, resolved, abortSignal);
	}

	async canonicalPath(p: string, abortSignal?: AbortSignal): Promise<Result<string, FileError>> {
		const resolved = this.resolvePath(p);
		return this.runFile(this.fs.realPath(resolved), resolved, abortSignal);
	}

	async exists(p: string, abortSignal?: AbortSignal): Promise<Result<boolean, FileError>> {
		const result = await this.fileInfo(p, abortSignal);
		if (result.ok) return ok(true);
		if (result.error.code === "not_found") return ok(false);
		return err(result.error);
	}

	async createDir(
		p: string,
		options?: { recursive?: boolean; abortSignal?: AbortSignal },
	): Promise<Result<void, FileError>> {
		const resolved = this.resolvePath(p);
		return this.runFile(
			this.fs.makeDirectory(resolved, { recursive: options?.recursive ?? true }),
			resolved,
			options?.abortSignal,
		);
	}

	async remove(
		p: string,
		options?: { recursive?: boolean; force?: boolean; abortSignal?: AbortSignal },
	): Promise<Result<void, FileError>> {
		const resolved = this.resolvePath(p);
		return this.runFile(
			this.fs.remove(resolved, { recursive: options?.recursive ?? false, force: options?.force ?? false }),
			resolved,
			options?.abortSignal,
		);
	}

	async createTempDir(prefix: string = "tmp-", abortSignal?: AbortSignal): Promise<Result<string, FileError>> {
		return this.runFile(this.fs.makeTempDirectory({ prefix }), undefined, abortSignal);
	}

	async createTempFile(options?: {
		prefix?: string;
		suffix?: string;
		abortSignal?: AbortSignal;
	}): Promise<Result<string, FileError>> {
		const dir = await this.createTempDir("tmp-", options?.abortSignal);
		if (!dir.ok) return dir;
		const filePath = this.path.join(
			dir.value,
			`${options?.prefix ?? ""}${crypto.randomUUID()}${options?.suffix ?? ""}`,
		);
		const written = await this.writeFile(filePath, "", options?.abortSignal);
		if (!written.ok) return written;
		return ok(filePath);
	}

	// ---------------------------------------------------------------------------
	// Shell
	// ---------------------------------------------------------------------------

	private shellConfig: { shell: string; args: string[] } | undefined;

	private pathExists(p: string): Effect.Effect<boolean> {
		return this.fs.exists(p).pipe(Effect.orElseSucceed(() => false));
	}

	private probeBashOnPath(): Effect.Effect<string | undefined> {
		const isWindows = typeof process !== "undefined" && process.platform === "win32";
		const cmd = isWindows ? Command.make("where", "bash.exe") : Command.make("which", "bash");
		const self = this;
		return Effect.gen(function* () {
			const output = yield* Command.string(cmd);
			const first = output.trim().split(/\r?\n/)[0];
			if (!first) return undefined;
			return (yield* self.pathExists(first)) ? first : undefined;
		}).pipe(
			Effect.timeout("5 seconds"),
			Effect.provideService(CommandExecutor.CommandExecutor, this.executor),
			Effect.catchAllCause(() => Effect.succeed(undefined)),
		);
	}

	private getShellConfig(): Effect.Effect<{ shell: string; args: string[] }, ExecutionError> {
		const self = this;
		return Effect.gen(function* () {
			if (self.shellConfig) return self.shellConfig;
			const custom = self.options.shellPath;
			let config: { shell: string; args: string[] };
			if (custom !== undefined) {
				if (!(yield* self.pathExists(custom))) {
					return yield* Effect.fail(
						new ExecutionError("shell_unavailable", `Custom shell path not found: ${custom}`),
					);
				}
				config = { shell: custom, args: ["-c"] };
			} else if (typeof process !== "undefined" && process.platform === "win32") {
				const candidates: string[] = [];
				if (process.env.ProgramFiles) candidates.push(`${process.env.ProgramFiles}\\Git\\bin\\bash.exe`);
				if (process.env["ProgramFiles(x86)"]) candidates.push(`${process.env["ProgramFiles(x86)"]}\\Git\\bin\\bash.exe`);
				let found: string | undefined;
				for (const candidate of candidates) {
					if (yield* self.pathExists(candidate)) {
						found = candidate;
						break;
					}
				}
				found ??= yield* self.probeBashOnPath();
				if (!found) return yield* Effect.fail(new ExecutionError("shell_unavailable", "No bash shell found"));
				config = { shell: found, args: ["-c"] };
			} else if (yield* self.pathExists("/bin/bash")) {
				config = { shell: "/bin/bash", args: ["-c"] };
			} else {
				const onPath = yield* self.probeBashOnPath();
				config = { shell: onPath ?? "sh", args: ["-c"] };
			}
			// Cache discovery only — a custom shellPath miss is re-checked each call like pi.
			self.shellConfig = config;
			return config;
		});
	}

	async exec(
		command: string,
		options?: ExecutionEnvExecOptions,
	): Promise<Result<{ stdout: string; stderr: string; exitCode: number }, ExecutionError>> {
		if (options?.abortSignal?.aborted) return err(new ExecutionError("aborted", "aborted"));
		const self = this;
		const cwd = options?.cwd ? this.resolvePath(options.cwd) : this.cwd;

		const program = Effect.gen(function* () {
			const shellConfig = yield* self.getShellConfig();
			let stdout = "";
			let stderr = "";

			const cmd = Command.make(shellConfig.shell, ...shellConfig.args, command).pipe(
				Command.workingDirectory(cwd),
				Command.env({ ...self.options.shellEnv, ...options?.env }),
			);

			const exitCode = yield* Effect.scoped(
				Effect.gen(function* () {
					const proc = yield* self.executor.start(cmd).pipe(
						Effect.mapError(
							(error) => new ExecutionError("spawn_error", toError(error).message, toError(error)),
						),
					);
					const consume = (
						stream: Stream.Stream<Uint8Array, unknown>,
						onChunk: (chunk: string) => void,
					) =>
						stream.pipe(
							Stream.decodeText("utf8"),
							Stream.runForEach((chunk) =>
								Effect.try({
									try: () => onChunk(chunk),
									catch: (e) =>
										new CallbackError(
											new ExecutionError("callback_error", toError(e).message, toError(e)),
										),
								}),
							),
						);
					const [code] = yield* Effect.all(
						[
							proc.exitCode,
							consume(proc.stdout, (chunk) => {
								stdout += chunk;
								options?.onStdout?.(chunk);
							}),
							consume(proc.stderr, (chunk) => {
								stderr += chunk;
								options?.onStderr?.(chunk);
							}),
						],
						{ concurrency: 3 },
					);
					return code;
				}),
			);
			return { stdout, stderr, exitCode: Number(exitCode) };
		}).pipe(
			options?.timeout !== undefined
				? Effect.timeoutFail({
						duration: Math.round(options.timeout * 1000),
						onTimeout: () => new ExecutionError("timeout", `timeout:${options.timeout}`),
					})
				: (eff) => eff,
			Effect.catchIf(
				(e): e is CallbackError => e instanceof CallbackError,
				(e) => Effect.fail(e.error),
			),
			Effect.map((value) => ok<{ stdout: string; stderr: string; exitCode: number }, ExecutionError>(value)),
			Effect.catchAllCause((cause) =>
				Effect.succeed(
					err<{ stdout: string; stderr: string; exitCode: number }, ExecutionError>(
						causeToExecutionError(cause as Cause.Cause<unknown>),
					),
				),
			),
		);

		try {
			return await this.runEffect(program, options?.abortSignal);
		} catch {
			return err(new ExecutionError(options?.abortSignal?.aborted ? "aborted" : "unknown", "aborted"));
		}
	}

	async cleanup(): Promise<void> {
		// no resources owned by the adapter itself
	}
}
