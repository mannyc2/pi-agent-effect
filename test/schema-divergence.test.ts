/**
 * Pins the divergence limits between the two validation boundaries of `makeEffectTool`:
 *
 *   gate    = pi's `validateToolArguments` running the JSON Schema derived by
 *             `Schema.toJsonSchemaDocument` (the model-facing boundary; failures become
 *             retryable error tool results)
 *   decode  = `Schema.decodeUnknownEffect` on the original effect/Schema
 *             (the app-facing boundary; runs inside the tool's execute wrapper)
 *
 * Invariants under test:
 *   - where the boundaries diverge, the outcome is a retryable error (gate rejection or
 *     decode rejection), with ONE pinned exception: record-field coercion, where the gate
 *     mangles type-mismatched values into type-correct ones that decode then accepts.
 *   - the gate is stricter in one direction (extra keys), decode in the other (predicates,
 *     transforms) — neither is a superset of the other.
 */
import { validateToolArguments } from "@earendil-works/pi-ai";
import { Effect, Exit, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { makeEffectTool } from "../src/tools.ts";

type GateResult = { passed: true; value: unknown } | { passed: false };

/** Same flattening as `makeEffectTool`: single root schema with inline `$defs`. */
const toJsonSchema = (schema: Schema.Top): unknown => {
	const doc = Schema.toJsonSchemaDocument(schema);
	return Object.keys(doc.definitions).length === 0 ? doc.schema : { ...doc.schema, $defs: doc.definitions };
};

const gate = (schema: Schema.Top, args: unknown): GateResult => {
	const tool = { name: "t", description: "", parameters: toJsonSchema(schema) as never };
	try {
		return { passed: true, value: validateToolArguments(tool as never, { type: "toolCall", id: "1", name: "t", arguments: args as never }) };
	} catch {
		return { passed: false };
	}
};

const decodes = (schema: Schema.Top, value: unknown): boolean =>
	Exit.isSuccess(Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown>)(value));

describe("schema divergence limits: gate (pi JSON Schema) vs decode (effect/Schema)", () => {
	it("built-in checks are ENFORCED by the gate — no divergence", () => {
		const minLength = Schema.Struct({ name: Schema.String.check(Schema.isMinLength(3)) });
		expect(gate(minLength, { name: "abcd" }).passed).toBe(true);
		expect(gate(minLength, { name: "a" }).passed).toBe(false);

		const pattern = Schema.Struct({ id: Schema.String.check(Schema.isPattern(/^[a-z]+$/)) });
		expect(gate(pattern, { id: "ABC" }).passed).toBe(false);

		const range = Schema.Struct({ n: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })) });
		expect(gate(range, { n: 99 }).passed).toBe(false);

		const literal = Schema.Struct({ mode: Schema.Literals(["a", "b"]) });
		expect(gate(literal, { mode: "c" }).passed).toBe(false);

		// checks nested inside arrays survive too
		const nested = Schema.Struct({ tags: Schema.Array(Schema.String.check(Schema.isMinLength(1))) });
		expect(gate(nested, { tags: [""] }).passed).toBe(false);
	});

	it("THE divergence window: custom filter predicates without a structured check", () => {
		const email = Schema.Struct({
			email: Schema.String.check(Schema.makeFilter((s) => s.includes("@") || "must contain @")),
		});
		const result = gate(email, { email: "nope" });
		expect(result.passed).toBe(true); // gate cannot see the predicate...
		expect(decodes(email, { email: "nope" })).toBe(false); // ...decode catches it (retryable)
	});

	it("the divergence window CLOSES with a structured check alongside the predicate", () => {
		const email = Schema.Struct({
			email: Schema.String.check(
				Schema.makeFilter((s) => s.includes("@") || "must contain @"),
				Schema.isPattern(/@/),
			),
		});
		expect(gate(email, { email: "nope" }).passed).toBe(false); // now enforced at the gate
		expect(gate(email, { email: "x@y" }).passed).toBe(true);
	});

	it("transforms diverge BY DESIGN: gate validates the encoded side, decode transforms", () => {
		// v4 note: NumberFromString decodes "abc" to NaN and ACCEPTS it; FiniteFromString is
		// the strict codec matching v3 NumberFromString semantics. Pinned here so the
		// footgun stays visible.
		const lax = Schema.Struct({ count: Schema.NumberFromString });
		expect(decodes(lax, { count: "abc" })).toBe(true); // NaN — silently type-correct!

		const counted = Schema.Struct({ count: Schema.FiniteFromString });
		const good = gate(counted, { count: "42" });
		expect(good.passed).toBe(true);
		expect(Schema.decodeUnknownSync(counted)(good.passed ? good.value : null)).toEqual({ count: 42 });
		// a type-correct but untransformable payload passes the gate, decode rejects
		const bad = gate(counted, { count: "abc" });
		expect(bad.passed).toBe(true);
		expect(decodes(counted, { count: "abc" })).toBe(false);
	});

	it("defaults are applied by decode, invisible to the gate", () => {
		const limited = Schema.Struct({ limit: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(10))) });
		const result = gate(limited, {});
		expect(result.passed).toBe(true);
		expect(Schema.decodeUnknownSync(limited)(result.passed ? result.value : null)).toEqual({ limit: 10 });
	});

	it("HARD LIMIT: schemas with no JSON representation degenerate silently (v4 behavior change)", async () => {
		// In Effect 3, JSONSchema.make threw "Missing annotation" at tool construction.
		// In Effect 4, toJsonSchemaDocument emits a degenerate `{type: "null"}` for
		// non-serializable types like a bare Date instance, so construction SUCCEEDS and
		// every call is rejected at the gate instead (still retryable, but later).
		const definition = {
			name: "bad",
			label: "Bad",
			description: "uses a non-serializable schema",
			parameters: Schema.Struct({ when: Schema.instanceOf(Date) }),
			execute: () => Effect.succeed({ content: [], isError: false as const, details: undefined }),
		};
		await expect(Effect.runPromise(makeEffectTool(definition))).resolves.toBeDefined();
		expect(gate(Schema.Struct({ when: Schema.instanceOf(Date) }), { when: "2026-01-01" }).passed).toBe(false);
	});

	it("COERCION HAZARD: pi's gate coerces type-mismatched values before checking", () => {
		// Value.Convert turns 1 into "1" for a string field — gate passes, decode sees the
		// coerced value. Type-correct, but lossy: unions coerce toward the first member.
		const named = Schema.Struct({ name: Schema.String });
		const coerced = gate(named, { name: 1 });
		expect(coerced).toEqual({ passed: true, value: { name: "1" } });

		const union = Schema.Struct({ v: Schema.Union([Schema.String, Schema.Number]) });
		const boolIn = gate(union, { v: true });
		expect(boolIn).toEqual({ passed: true, value: { v: "true" } });
	});

	it("realistic: batch-edit tool — array of discriminated-union operations", () => {
		const EditOp = Schema.Union([
			Schema.Struct({ kind: Schema.Literal("insert"), line: Schema.Int, text: Schema.String }),
			Schema.Struct({ kind: Schema.Literal("delete"), startLine: Schema.Int, endLine: Schema.Int }),
			Schema.Struct({ kind: Schema.Literal("replace"), startLine: Schema.Int, endLine: Schema.Int, text: Schema.String }),
		]);
		const BatchEdit = Schema.Struct({
			path: Schema.String.check(Schema.isMinLength(1)),
			edits: Schema.Array(EditOp).check(Schema.isMinLength(1)),
		});
		const valid = {
			path: "a.ts",
			edits: [{ kind: "insert", line: 1, text: "x" }, { kind: "delete", startLine: 2, endLine: 3 }],
		};
		expect(gate(BatchEdit, valid).passed).toBe(true);
		// the gate enforces union structure deep inside arrays:
		expect(gate(BatchEdit, { path: "a.ts", edits: [{ kind: "remove", startLine: 2, endLine: 3 }] }).passed).toBe(false);
		expect(gate(BatchEdit, { path: "a.ts", edits: [{ kind: "insert", line: 1 }] }).passed).toBe(false);
		expect(gate(BatchEdit, { path: "a.ts", edits: [] }).passed).toBe(false);
		// v4 behavior change: v3's JSONSchema.make emitted $refs that blocked pi's
		// Value.Convert inside union members; v4 inlines these schemas, so the
		// COERCION HAZARD now reaches union members too: line: "1" is coerced to 1.
		const coerced = gate(BatchEdit, { path: "a.ts", edits: [{ kind: "insert", line: "1", text: "x" }] });
		expect(coerced).toEqual({ passed: true, value: { path: "a.ts", edits: [{ kind: "insert", line: 1, text: "x" }] } });
	});

	it("realistic: gate is STRICTER than decode for hallucinated extra keys (additionalProperties: false)", () => {
		const named = Schema.Struct({ name: Schema.String });
		const withExtra = { name: "x", force: true };
		expect(gate(named, withExtra).passed).toBe(false); // gate rejects -> model retries
		expect(decodes(named, withExtra)).toBe(true); // decode alone would have ignored the extra key
	});

	it("realistic: deep search DSL — nested checks enforced, nested transforms diverge", () => {
		const DateFromString = Schema.DateFromString.check(Schema.isDateValid());
		const SearchQuery = Schema.Struct({
			query: Schema.String,
			filters: Schema.optionalKey(
				Schema.Struct({
					dateRange: Schema.optionalKey(Schema.Struct({ from: DateFromString, to: Schema.optionalKey(DateFromString) })),
					limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).pipe(
						Schema.withDecodingDefaultKey(Effect.succeed(25)),
					),
				}),
			),
		});
		expect(gate(SearchQuery, { query: "foo" }).passed).toBe(true);
		// a check three levels deep is still enforced at the gate:
		expect(gate(SearchQuery, { query: "foo", filters: { limit: 5000 } }).passed).toBe(false);
		// a transform three levels deep is the usual window: gate passes, decode rejects retryably
		const badDate = { query: "foo", filters: { dateRange: { from: "yesterday-ish" } } };
		expect(gate(SearchQuery, badDate).passed).toBe(true);
		expect(decodes(SearchQuery, badDate)).toBe(false);
	});

	it("realistic HAZARD: record fields silently absorb coerced values end to end", () => {
		// This is the one case where divergence does NOT end in a retryable error:
		// the gate coerces {team: 42} to {team: "42"}, decode accepts the mangled value,
		// and type-correct-but-wrong data reaches app code. Pinned so a behavior change is visible.
		const Labeled = Schema.Struct({ labels: Schema.Record(Schema.String, Schema.String) });
		const result = gate(Labeled, { labels: { team: 42 } });
		expect(result).toEqual({ passed: true, value: { labels: { team: "42" } } });
		expect(decodes(Labeled, result.passed ? result.value : null)).toBe(true);
	});

	it("realistic: recursive schemas ($ref recursion) work and are enforced deep", () => {
		interface TreeNode {
			readonly name: string;
			readonly children: ReadonlyArray<TreeNode>;
		}
		const TreeNode: Schema.Schema<TreeNode> = Schema.Struct({
			name: Schema.String,
			children: Schema.Array(Schema.suspend((): Schema.Schema<TreeNode> => TreeNode)),
		}).annotate({ identifier: "TreeNode" });
		const Plan = Schema.Struct({ root: TreeNode });
		const deep = { root: { name: "a", children: [{ name: "b", children: [{ name: "c", children: [] }] }] } };
		expect(gate(Plan, deep).passed).toBe(true);
		expect(decodes(Plan, deep)).toBe(true);
		const badLeaf = { root: { name: "a", children: [{ name: "b", children: [{ name: 42, children: [] }] }] } };
		expect(gate(Plan, badLeaf).passed).toBe(false);
		expect(gate(Plan, { root: { name: "a", children: [{ name: "b" }] } }).passed).toBe(false);
	});

	it("realistic: bulk payloads (5k rows) validate fast and catch a bad row at the tail", () => {
		const Bulk = Schema.Struct({ rows: Schema.Array(Schema.Struct({ id: Schema.Int, value: Schema.String })) });
		const rows = Array.from({ length: 5000 }, (_, i) => ({ id: i, value: `v${i}` }));
		const start = performance.now();
		expect(gate(Bulk, { rows }).passed).toBe(true);
		expect(decodes(Bulk, { rows })).toBe(true);
		expect(gate(Bulk, { rows: [...rows.slice(0, 4999), { id: "x", value: 1 }] }).passed).toBe(false);
		expect(performance.now() - start).toBeLessThan(2000); // observed ~tens of ms; generous CI bound
	});

	it("end-to-end: a gate-passing, decode-failing call rejects from execute (retryable path)", async () => {
		const tool = await Effect.runPromise(
			makeEffectTool({
				name: "register",
				label: "Register",
				description: "register an email",
				parameters: Schema.Struct({
					email: Schema.String.check(Schema.makeFilter((s) => s.includes("@") || "must contain @")),
				}),
				execute: (_id, params) =>
					Effect.succeed({ content: [{ type: "text" as const, text: params.email }], isError: false, details: undefined }),
			}),
		);
		// simulate the agent loop: gate first (passes — the divergence window)...
		const validated = validateToolArguments(tool as never, {
			type: "toolCall",
			id: "1",
			name: "register",
			arguments: { email: "nope" },
		});
		// ...then execute, where the decode rejects -> pi turns this into an error tool result
		await expect(tool.execute("1", validated)).rejects.toThrow(/must contain @/);
		// and a valid call flows through with decoded params
		const ok = await tool.execute("1", { email: "x@y" });
		expect(ok.content).toEqual([{ type: "text", text: "x@y" }]);
	});
});
