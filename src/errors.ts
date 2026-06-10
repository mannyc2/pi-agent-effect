import { ExecutionError, FileError, type FileErrorCode, toError } from "@earendil-works/pi-agent-core";
import * as PlatformError from "@effect/platform/Error";
import * as Cause from "effect/Cause";

function hasStringCode(value: object): value is { code: string } {
	// `in` narrows `object` to `object & Record<"code", unknown>` (TS 4.9+), so no cast is needed.
	return "code" in value && typeof value.code === "string";
}

/** Extract a Node-style errno code (`ENOENT`, `ENOTDIR`, ...) from an error cause chain, when present. */
function errnoCode(cause: unknown): string | undefined {
	let current = cause;
	for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth++) {
		if (typeof current === "object" && hasStringCode(current)) {
			return current.code;
		}
		current = current instanceof Error ? current.cause : undefined;
	}
	return undefined;
}

const errnoToFileCode: Readonly<Record<string, FileErrorCode>> = {
	ABORT_ERR: "aborted",
	ENOENT: "not_found",
	EACCES: "permission_denied",
	EPERM: "permission_denied",
	ENOTDIR: "not_directory",
	EISDIR: "is_directory",
	EINVAL: "invalid",
};

function codeFromErrno(errno: string | undefined): FileErrorCode | undefined {
	// hasOwn guard: errnos come from arbitrary error `code` fields, and a plain
	// indexed lookup would surface inherited keys like "constructor".
	return errno !== undefined && Object.hasOwn(errnoToFileCode, errno) ? errnoToFileCode[errno] : undefined;
}

const reasonToFileCode: Partial<Record<PlatformError.SystemErrorReason, FileErrorCode>> = {
	NotFound: "not_found",
	PermissionDenied: "permission_denied",
	InvalidData: "invalid",
};

function codeFromReason(reason: PlatformError.SystemErrorReason): FileErrorCode {
	return reasonToFileCode[reason] ?? "unknown";
}

/**
 * Map a `@effect/platform` `PlatformError` (or any unknown failure) to a pi `FileError`.
 *
 * Specific reasons map directly; non-specific reasons (`Unknown`, `BadResource`, ...) fall back
 * to sniffing the underlying Node errno so `not_directory` / `is_directory` fidelity is preserved
 * on Node while degrading to `unknown` on other platforms.
 */
export function toFileError(error: unknown, path?: string): FileError {
	if (error instanceof FileError) return error;
	const cause = toError(error);
	if (PlatformError.isPlatformError(error)) {
		const errorPath =
			error._tag === "SystemError" && typeof error.pathOrDescriptor === "string" ? error.pathOrDescriptor : path;
		const errnoMapped = codeFromErrno(errnoCode(error.cause));
		if (errnoMapped !== undefined) return new FileError(errnoMapped, error.message, errorPath, cause);
		if (error._tag === "BadArgument") return new FileError("invalid", error.message, errorPath, cause);
		return new FileError(codeFromReason(error.reason), error.message, errorPath, cause);
	}
	const errnoMapped = codeFromErrno(errnoCode(error));
	if (errnoMapped !== undefined) return new FileError(errnoMapped, cause.message, path, cause);
	return new FileError("unknown", cause.message, path, cause);
}

/** Map an Effect `Cause` to a pi `FileError`. Interruption becomes `aborted`. */
export function causeToFileError(cause: Cause.Cause<unknown>, path?: string): FileError {
	if (Cause.isInterruptedOnly(cause)) return new FileError("aborted", "aborted", path);
	const failure = Cause.failureOption(cause);
	if (failure._tag === "Some") return toFileError(failure.value, path);
	return toFileError(Cause.squash(cause), path);
}

/** Map an Effect `Cause` to a pi `ExecutionError`. Interruption becomes `aborted`. */
export function causeToExecutionError(cause: Cause.Cause<unknown>): ExecutionError {
	if (Cause.isInterruptedOnly(cause)) return new ExecutionError("aborted", "aborted");
	const failure = Cause.failureOption(cause);
	const error = failure._tag === "Some" ? failure.value : Cause.squash(cause);
	if (error instanceof ExecutionError) return error;
	const normalized = toError(error);
	return new ExecutionError("unknown", normalized.message, normalized);
}
