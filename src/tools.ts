import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { TSchema } from "@earendil-works/pi-ai";
import * as Effect from "effect/Effect";
import type * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";

export interface EffectToolDefinition<A, I, TDetails, R>
	extends Omit<AgentTool<TSchema, TDetails>, "parameters" | "execute"> {
	/** Tool parameters as an `effect/Schema` codec. The model-facing JSON schema is derived from it. */
	parameters: Schema.Codec<A, I>;
	/** Tool implementation as an Effect with full access to the app's services `R`. Receives decoded params. */
	execute: (
		toolCallId: string,
		params: A,
		onUpdate?: AgentToolUpdateCallback<TDetails>,
	) => Effect.Effect<AgentToolResult<TDetails>, unknown, R>;
}

/**
 * Define a pi `AgentTool` from an `effect/Schema` — no TypeBox in sight.
 *
 * The schema is converted to JSON Schema for the model (pi's argument validator accepts plain
 * JSON Schema objects), and incoming arguments are decoded with the Schema before `execute`
 * runs, so the implementation receives fully validated, transformed `A` values. Decode failures
 * reject the call, which pi returns to the model as a retryable error tool result.
 *
 * The ambient services `R` are captured at construction; the tool-call AbortSignal interrupts
 * the fiber.
 */
/**
 * pi's argument validator accepts plain JSON Schema objects at runtime, but its static type is
 * TypeBox's `TSchema`. The mismatch is type-level only; this helper is the single sanctioned
 * boundary cast between the two schema worlds.
 */
const asTSchema = (schema: JsonSchema.JsonSchema): TSchema => schema as unknown as TSchema;

/** Flatten a JSON Schema document into a single self-contained root schema with inline `$defs`. */
function documentToRootSchema(doc: JsonSchema.Document<"draft-2020-12">): JsonSchema.JsonSchema {
	if (Object.keys(doc.definitions).length === 0) return doc.schema;
	return { ...doc.schema, $defs: doc.definitions };
}

export const makeEffectTool = <A, I, TDetails, R>(
	definition: EffectToolDefinition<A, I, TDetails, R>,
): Effect.Effect<AgentTool<TSchema, TDetails>, never, R> =>
	Effect.gen(function* () {
		const context = yield* Effect.context<R>();
		const { execute, parameters, ...rest } = definition;
		const jsonSchema = asTSchema(documentToRootSchema(Schema.toJsonSchemaDocument(parameters)));
		const decode = Schema.decodeUnknownEffect(parameters);
		return {
			...rest,
			parameters: jsonSchema,
			execute: (toolCallId, params, signal, onUpdate) =>
				Effect.runPromiseWith(context)(
					decode(params).pipe(Effect.flatMap((decoded) => execute(toolCallId, decoded, onUpdate))),
					{ signal },
				),
		} satisfies AgentTool<TSchema, TDetails>;
	});
