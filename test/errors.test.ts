import * as PlatformError from "effect/PlatformError";
import { describe, expect, it } from "vitest";
import { toFileError } from "../src/errors.ts";

const sys = (tag: PlatformError.SystemErrorTag, cause?: unknown) =>
	PlatformError.systemError({ _tag: tag, module: "FileSystem", method: "test", pathOrDescriptor: "/tmp/x", cause });

describe("toFileError", () => {
	it("maps SystemError tags to pi codes", () => {
		expect(toFileError(sys("NotFound")).code).toBe("not_found");
		expect(toFileError(sys("PermissionDenied")).code).toBe("permission_denied");
		expect(toFileError(sys("InvalidData")).code).toBe("invalid");
		expect(toFileError(sys("AlreadyExists")).code).toBe("unknown");
		expect(toFileError(sys("Busy")).code).toBe("unknown");
	});

	it("sniffs Node errnos from non-specific tags", () => {
		expect(toFileError(sys("Unknown", Object.assign(new Error("x"), { code: "ENOTDIR" }))).code).toBe("not_directory");
		expect(toFileError(sys("BadResource", Object.assign(new Error("x"), { code: "EISDIR" }))).code).toBe("is_directory");
		expect(toFileError(sys("Unknown", Object.assign(new Error("x"), { code: "EINVAL" }))).code).toBe("invalid");
		expect(toFileError(sys("Unknown", Object.assign(new Error("x"), { code: "EWEIRD" }))).code).toBe("unknown");
	});

	it("prefers errno over a non-specific tag but keeps the path", () => {
		const error = toFileError(sys("Unknown", Object.assign(new Error("boom"), { code: "ENOENT" })));
		expect(error.code).toBe("not_found");
		expect(error.path).toBe("/tmp/x");
	});

	it("maps BadArgument to invalid", () => {
		const error = toFileError(
			PlatformError.badArgument({ module: "FileSystem", method: "test", description: "bad input" }),
		);
		expect(error.code).toBe("invalid");
	});

	it("maps bare errno-bearing errors and unknown values", () => {
		expect(toFileError(Object.assign(new Error("x"), { code: "EACCES" })).code).toBe("permission_denied");
		expect(toFileError("boom").code).toBe("unknown");
		expect(toFileError(undefined).code).toBe("unknown");
	});
});
