/**
 * Runner-agnostic ExecutionEnv conformance suite, ported from pi's nodejs-env.test.ts.
 *
 * Parameterized over the test framework (vitest and bun:test share the API surface used
 * here) and the platform layer, so the same observable-behavior contract is asserted
 * against NodeServices.layer (vitest) and BunServices.layer (bun test).
 */
import { mkdtempSync } from "node:fs";
import { access, lstat, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExecutionEnv, FileError, getOrThrow } from "@earendil-works/pi-agent-core";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { type LstatCapability, makeExecutionEnv, type MakeExecutionEnvOptions } from "../src/execution-env.ts";

type PlatformLayer = Layer.Layer<
	FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner,
	unknown,
	never
>;

export interface ConformanceTestApi {
	describe: (name: string, body: () => void) => void;
	it: (name: string, body: () => Promise<void>) => void;
	expect: (actual: unknown) => any;
}

export const nodeLstat: LstatCapability = async (path) => {
	const stats = await lstat(path);
	const kind = stats.isFile()
		? "file"
		: stats.isDirectory()
			? "directory"
			: stats.isSymbolicLink()
				? "symlink"
				: undefined;
	if (kind === undefined) return undefined;
	return { kind, size: stats.size, mtimeMs: stats.mtimeMs };
};

export function describeExecutionEnv(name: string, layer: PlatformLayer, api: ConformanceTestApi): void {
	const { describe, it, expect } = api;
	const createTempDir = () => mkdtempSync(join(tmpdir(), "effect-env-test-"));
	const makeEnv = (options: MakeExecutionEnvOptions): Promise<ExecutionEnv> =>
		Effect.runPromise(makeExecutionEnv(options).pipe(Effect.provide(layer)) as Effect.Effect<ExecutionEnv>);

	describe(name, () => {
		it("reads, writes, lists, and removes files and directories", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			expect(getOrThrow(await env.absolutePath("nested/child"))).toBe(join(root, "nested/child"));
			expect(getOrThrow(await env.joinPath([root, "nested", "child"]))).toBe(join(root, "nested", "child"));
			getOrThrow(await env.createDir("nested/child"));
			getOrThrow(await env.writeFile("nested/child/file.txt", "hel"));
			getOrThrow(await env.appendFile("nested/child/file.txt", "lo"));
			expect(getOrThrow(await env.readTextFile("nested/child/file.txt"))).toBe("hello");
			expect(getOrThrow(await env.readTextLines("nested/child/file.txt", { maxLines: 1 }))).toEqual(["hello"]);
			expect(Buffer.from(getOrThrow(await env.readBinaryFile("nested/child/file.txt"))).toString("utf8")).toBe(
				"hello",
			);

			const entries = getOrThrow(await env.listDir("nested/child"));
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({
				name: "file.txt",
				path: join(root, "nested/child/file.txt"),
				kind: "file",
				size: 5,
			});
			expect(typeof entries[0]!.mtimeMs).toBe("number");
			expect(entries[0]!.mtimeMs).toBeGreaterThan(0);

			expect(getOrThrow(await env.exists("nested/child/file.txt"))).toBe(true);
			getOrThrow(await env.remove("nested/child/file.txt"));
			expect(getOrThrow(await env.exists("nested/child/file.txt"))).toBe(false);
		});

		it("returns fileInfo for files, directories, and symlinks with the lstat capability", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root, lstat: nodeLstat });
			getOrThrow(await env.createDir("dir", { recursive: true }));
			getOrThrow(await env.writeFile("dir/file.txt", "hello"));
			await symlink(join(root, "dir/file.txt"), join(root, "file-link"));
			await symlink(join(root, "dir"), join(root, "dir-link"));

			expect(getOrThrow(await env.fileInfo("dir"))).toMatchObject({ name: "dir", kind: "directory" });
			expect(getOrThrow(await env.fileInfo("dir/file.txt"))).toMatchObject({
				name: "file.txt",
				kind: "file",
				size: 5,
			});
			expect(getOrThrow(await env.fileInfo("file-link"))).toMatchObject({ name: "file-link", kind: "symlink" });
			expect(getOrThrow(await env.fileInfo("dir-link"))).toMatchObject({ name: "dir-link", kind: "symlink" });
			expect(getOrThrow(await env.canonicalPath("file-link"))).toBe(await realpath(join(root, "dir/file.txt")));
		});

		it("reports symlink targets without the lstat capability (documented degradation)", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			getOrThrow(await env.writeFile("target.txt", "hello"));
			await symlink(join(root, "target.txt"), join(root, "link.txt"));
			expect(getOrThrow(await env.fileInfo("link.txt"))).toMatchObject({ kind: "file", size: 5 });
		});

		it("lists symlinks as symlinks with the lstat capability", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root, lstat: nodeLstat });
			getOrThrow(await env.writeFile("target.txt", "hello"));
			await symlink(join(root, "target.txt"), join(root, "link.txt"));

			const entries = getOrThrow(await env.listDir("."));
			expect(
				entries
					.map((entry) => ({ name: entry.name, kind: entry.kind }))
					.sort((a, b) => a.name.localeCompare(b.name)),
			).toEqual([
				{ name: "link.txt", kind: "symlink" },
				{ name: "target.txt", kind: "file" },
			]);
		});

		it("stops reading text lines at the requested limit", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			getOrThrow(await env.writeFile("file.txt", "one\ntwo\nthree"));
			expect(getOrThrow(await env.readTextLines("file.txt", { maxLines: 1 }))).toEqual(["one"]);
			expect(getOrThrow(await env.readTextLines("file.txt"))).toEqual(["one", "two", "three"]);
			expect(getOrThrow(await env.readTextLines("file.txt", { maxLines: 0 }))).toEqual([]);
		});

		it("returns FileError for missing paths and keeps exists false for missing paths", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			const info = await env.fileInfo("missing.txt");
			expect(info.ok).toBe(false);
			if (!info.ok) {
				expect(info.error).toBeInstanceOf(FileError);
				expect(info.error).toMatchObject({ name: "FileError", code: "not_found" });
			}
			expect(getOrThrow(await env.exists("missing.txt"))).toBe(false);
		});

		it("returns FileError not_directory for listing non-directories", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			getOrThrow(await env.writeFile("file.txt", "hello"));
			const result = await env.listDir("file.txt");
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error).toBeInstanceOf(FileError);
				expect(result.error).toMatchObject({ code: "not_directory" });
			}
		});

		it("returns is_directory when reading a directory as a file", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			getOrThrow(await env.createDir("dir"));
			const result = await env.readTextFile("dir");
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toMatchObject({ code: "is_directory" });
		});

		it("appends to new files and creates parent directories", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			getOrThrow(await env.appendFile("new/nested/file.txt", "a"));
			getOrThrow(await env.appendFile("new/nested/file.txt", "b"));
			expect(getOrThrow(await env.readTextFile("new/nested/file.txt"))).toBe("ab");
		});

		it("creates temporary directories and files", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			const tempDir = getOrThrow(await env.createTempDir("effect-env-test-"));
			await access(tempDir);
			const tempFile = getOrThrow(await env.createTempFile({ prefix: "prefix-", suffix: ".txt" }));
			await access(tempFile);
			expect(tempFile.endsWith(".txt")).toBe(true);
		});

		it("honors createDir recursive false and remove recursive/force options", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			const createResult = await env.createDir("missing/child", { recursive: false });
			expect(createResult.ok).toBe(false);
			if (!createResult.ok) expect(createResult.error).toMatchObject({ code: "not_found" });

			getOrThrow(await env.writeFile("dir/child/file.txt", "hello"));
			const removeDirectory = await env.remove("dir", { recursive: false });
			expect(removeDirectory.ok).toBe(false);
			getOrThrow(await env.remove("dir", { recursive: true }));
			expect(getOrThrow(await env.exists("dir"))).toBe(false);

			const removeMissing = await env.remove("missing", { force: false });
			expect(removeMissing.ok).toBe(false);
			getOrThrow(await env.remove("missing", { force: true }));
		});

		it("returns aborted results for pre-aborted cancellable file operations", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			getOrThrow(await env.writeFile("file.txt", "hello"));
			const controller = new AbortController();
			controller.abort();
			const signal = controller.signal;

			const results = await Promise.all([
				env.readTextFile("file.txt", signal),
				env.readTextLines("file.txt", { abortSignal: signal }),
				env.readBinaryFile("file.txt", signal),
				env.writeFile("other.txt", "hello", signal),
				env.listDir(".", signal),
			]);
			for (const result of results) {
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error).toMatchObject({ code: "aborted" });
			}
		});

		it("cleanup is best-effort", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			await env.cleanup();
		});

		it("executes commands in cwd with env overrides", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			const result = getOrThrow(
				await env.exec('printf \'%s:%s\' "$PWD" "$NODE_ENV_TEST"', {
					env: { NODE_ENV_TEST: "ok" },
				}),
			);
			expect(result).toEqual({ stdout: `${await realpath(root)}:ok`, stderr: "", exitCode: 0 });
		});

		it("merges shellEnv under per-call env overrides", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root, shellEnv: { A: "base", B: "base" } });
			const result = getOrThrow(await env.exec('printf "%s:%s" "$A" "$B"', { env: { B: "override" } }));
			expect(result.stdout).toBe("base:override");
		});

		it("streams stdout and stderr chunks", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			let stdout = "";
			let stderr = "";
			const result = getOrThrow(
				await env.exec("printf out; printf err >&2", {
					onStdout: (chunk) => {
						stdout += chunk;
					},
					onStderr: (chunk) => {
						stderr += chunk;
					},
				}),
			);
			expect(result).toEqual({ stdout: "out", stderr: "err", exitCode: 0 });
			expect(stdout).toBe("out");
			expect(stderr).toBe("err");
		});

		it("returns non-zero command exit codes as successful execution results", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			const result = getOrThrow(await env.exec("exit 7"));
			expect(result).toEqual({ stdout: "", stderr: "", exitCode: 7 });
		});

		it("returns timeout errors for commands exceeding the timeout", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			const result = await env.exec("sleep 5", { timeout: 0.05 });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toMatchObject({ code: "timeout" });
		});

		it("returns callback errors from exec stream handlers", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			const result = await env.exec("printf out", {
				onStdout: () => {
					throw new Error("callback failed");
				},
			});
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toMatchObject({ code: "callback_error", message: "callback failed" });
		});

		it("returns shell unavailable and spawn errors", async () => {
			const root = createTempDir();
			const missingShellEnv = await makeEnv({ cwd: root, shellPath: join(root, "missing-shell") });
			const missingShell = await missingShellEnv.exec("printf ok");
			expect(missingShell.ok).toBe(false);
			if (!missingShell.ok) expect(missingShell.error).toMatchObject({ code: "shell_unavailable" });

			const shellPath = join(root, "not-executable-shell");
			const env = await makeEnv({ cwd: root });
			getOrThrow(await env.writeFile(shellPath, "not executable"));
			const spawnErrorEnv = await makeEnv({ cwd: root, shellPath });
			const spawnError = await spawnErrorEnv.exec("printf ok");
			expect(spawnError.ok).toBe(false);
			if (!spawnError.ok) expect(["spawn_error", "unknown"]).toContain(spawnError.error.code);
		});

		it("returns an aborted result for aborted commands", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			const controller = new AbortController();
			const promise = env.exec("sleep 5", { abortSignal: controller.signal });
			setTimeout(() => controller.abort(), 50);
			const result = await promise;
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toMatchObject({ code: "aborted" });
		});

		it("returns an aborted result for pre-aborted commands", async () => {
			const root = createTempDir();
			const env = await makeEnv({ cwd: root });
			const controller = new AbortController();
			controller.abort();
			const result = await env.exec("printf ok", { abortSignal: controller.signal });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toMatchObject({ code: "aborted" });
		});
	});
}
