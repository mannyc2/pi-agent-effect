# @earendil-works/pi-agent-effect

Use [pi](https://github.com/earendil-works/pi) — the LLM agent harness behind
`@earendil-works/pi-agent-core` — inside an [Effect](https://effect.website) application.

pi gives you a complete, batteries-included agent loop: model streaming, tool calling, JSONL
session persistence, context compaction, and skills. But it talks to the outside world (files,
shell commands) through its own `ExecutionEnv` interface, and the only built-in implementation
uses Node APIs directly. If your app is built on Effect, that means pi runs *beside* your
runtime rather than *in* it: no layers, no structured interruption, no access to your services
from tools.

This package closes that gap, in two layers:

1. **The adapter** (`makeExecutionEnv`) — implements pi's `ExecutionEnv` on top of
   `@effect/platform`'s `FileSystem`, `Path`, and `CommandExecutor` services. The whole pi
   harness then runs on any Effect platform layer (`@effect/platform-node`, `-bun`, or a custom
   one) with identical observable behavior to pi's own Node implementation — same error codes,
   abort semantics, and shell behavior, verified by a ported conformance suite.
2. **The Effect-native facade** (`makeHarness`, `makeEffectTool`, `PiExecutionEnv`,
   `PiSessionRepo`) — optional sugar that makes pi feel like a native Effect library: the
   harness as a scoped resource, events as a `Stream`, prompts that respond to Effect
   interruption by aborting the agent, and tools whose implementations are Effects with full
   access to your app's services.

The package itself only imports `@effect/platform` interfaces — never `-node` — so the platform
choice stays in your app's layer composition.

## Level 1 — the adapter

```ts
import { makeExecutionEnv } from "@earendil-works/pi-agent-effect";
import { NodeContext, NodeRuntime } from "@effect/platform-node";
import { Effect } from "effect";

const program = Effect.gen(function* () {
  const env = yield* makeExecutionEnv({ cwd: process.cwd() });
  // env satisfies pi's ExecutionEnv: pass it to AgentHarness, JsonlSessionRepo, ...
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeContext.layer)));
```

Invariants preserved from pi's `NodeExecutionEnv`:

- Methods never throw or reject; all failures are `Result` errors with stable codes.
- Relative paths resolve against `cwd`.
- Per-call `AbortSignal`s interrupt the underlying fiber (`aborted` errors).
- `exec` discovers bash (`/bin/bash`, Git-bash on Windows, PATH probe, `sh -c` fallback),
  streams stdout/stderr callbacks, enforces timeouts, and kills the whole process group via
  Effect's scoped command executor.

### Error fidelity

`PlatformError` reasons map to pi `FileErrorCode`s; non-specific reasons fall back to sniffing
the underlying errno from the error cause, so `not_directory` / `is_directory` are exact on
Node and degrade to `unknown` on platforms that don't surface errnos. Measured: **Bun retains
full fidelity** — the entire conformance suite (error codes, exec timeout/abort/process-kill,
streaming callbacks) passes unchanged over `BunContext.layer` (`npm run test:bun`).

### Symlink caveat

`@effect/platform`'s `FileSystem.stat` follows symlinks and there is no `lstat`. By default
`fileInfo`/`listDir` therefore report a symlink's *target* kind and never `"symlink"`. The pi
harness doesn't depend on symlink detection, but Node apps can restore exact semantics via the
`lstat` option:

```ts
import { lstat } from "node:fs/promises";

makeExecutionEnv({
  cwd,
  lstat: async (path) => {
    const s = await lstat(path);
    const kind = s.isFile() ? "file" : s.isDirectory() ? "directory" : s.isSymbolicLink() ? "symlink" : undefined;
    return kind && { kind, size: s.size, mtimeMs: s.mtimeMs };
  },
});
```

## Level 2 — Effect-native facade

```ts
import { makeHarness, makeEffectTool, PiExecutionEnv, PiSessionRepo } from "@earendil-works/pi-agent-effect";
import { NodeContext } from "@effect/platform-node";
import { Effect, Layer, Schema, Stream } from "effect";

const AppLayer = PiSessionRepo.layerJsonl("/path/to/sessions").pipe(
  Layer.provideMerge(PiExecutionEnv.layer({ cwd: process.cwd() })),
  Layer.provide(NodeContext.layer),
);

const program = Effect.gen(function* () {
  const repo = yield* PiSessionRepo;
  const session = yield* Effect.promise(() => repo.create({ cwd: process.cwd() }));

  const tool = yield* makeEffectTool({
    name: "echo",
    label: "Echo",
    description: "echo a message",
    parameters: Schema.Struct({ message: Schema.String }),
    execute: (_id, { message }) =>
      Effect.succeed({ content: [{ type: "text", text: message }], isError: false, details: undefined }),
  });

  const { prompt, events } = yield* makeHarness({ session, model, tools: [tool] });
  yield* Stream.runForEach(events, (e) => Effect.log(e.type)).pipe(Effect.fork);
  return yield* prompt("hello"); // interruption -> harness.abort()
});

Effect.runPromise(program.pipe(Effect.provide(AppLayer), Effect.scoped));
```

- `makeHarness` is scoped: harness abort/teardown is tied to your `Scope`.
- `events` is a `Stream<AgentHarnessEvent>` (unbounded buffer; the harness never blocks).
- `prompt` maps Effect interruption to `harness.abort()`, so `Effect.race`/timeouts Just Work.
- `makeEffectTool` is TypeBox-free: parameters are an `effect/Schema`, converted to JSON Schema
  for the model (pi's validator accepts plain JSON Schema), and incoming arguments are decoded
  with the Schema before `execute` runs — so implementations receive validated, transformed
  values. It captures the ambient runtime: tool implementations are Effects with full access to
  your services, and the tool-call `AbortSignal` interrupts the fiber.
- `resultToEffect` / `fromResultPromise` / `effectToResult` bridge pi's `Result` and Effect.

### Tool schema limits (pinned by `test/schema-divergence.test.ts`)

Tool arguments cross two boundaries: pi's gate (the derived JSON Schema, validated before the
tool runs; failures are retryable error tool results) and the Schema decode (inside `execute`).
Neither is a superset of the other — the gate is stricter about extra keys, the decode about
predicates and transforms — but almost every divergence terminates as a retryable error rather
than bad data. The measured limits (including production-shaped schemas: discriminated-union
operation arrays, recursive `$ref` trees, deep optional DSLs, 5k-row payloads):

| Schema construct | Behavior |
|---|---|
| Built-in refinements (`minLength`, `pattern`, `int`, `between`, `Literal`, `minItems`) | Enforced by **both** boundaries, including nested deep in arrays, unions, and recursive schemas — no divergence. |
| Custom `Schema.filter` predicates | Invisible to the gate, caught retryably by decode. Close the window with a `jsonSchema` annotation: `Schema.filter(p, { jsonSchema: { pattern: "@" } })`. |
| Transforms (`NumberFromString`, `Schema.Date`, defaults, brands) | Diverge by design: the gate validates the encoded side; decode transforms. Untransformable-but-type-correct payloads reject retryably at decode, at any nesting depth. |
| Hallucinated extra keys | Gate is **stricter** than decode: derived schemas carry `additionalProperties: false`, so stray keys are rejected at the gate (decode alone would ignore them). |
| Recursive schemas (`Schema.suspend` + `identifier` annotation) | Work — `$defs`/`$ref` recursion is compiled and enforced by the gate. |
| No JSON representation (`DateFromSelf`, `MapFromSelf`, ...) | Fails fast at tool **construction** (`JSONSchema.make` throws), not at call time. |
| Type-mismatched scalars at top level | pi's gate **coerces** before checking (`1` → `"1"` for a string field); unions coerce toward the first member. Inside union members, mismatches are rejected instead. |
| **`Schema.Record` fields (the real hazard)** | The gate coerces record values (`{team: 42}` → `{team: "42"}`) and decode **accepts** the mangled result — the one case where wrong-but-type-correct data reaches app code instead of a retry. Prefer explicit structs, or add a `filter` in decode if exact values matter. |
| Bulk payloads | ~5k-row arrays validate through both boundaries in tens of milliseconds; tail-position errors are caught. |

## Examples

[`examples/`](examples/) has five runnable, fully offline demos (scripted faux model — no API
keys): the basic stack, harness hooks (permission gates, secret redaction, context pruning),
durable JSONL session persistence with forking, structured interruption of the agent loop, and a
fully virtual platform (in-memory FileSystem + synthetic CommandExecutor, no Node layer at all).
Run them with `npm run example:basic` / `:hooks` / `:sessions` / `:interrupt` / `:virtual`.

## pi-ai

pi-ai needs no adapter: fetch-based providers (Anthropic, OpenAI, Google, Mistral, gateways) work
on any platform. Bedrock and OAuth login flows are Node-only — a pi-ai constraint, not an adapter
one.

## Development

```sh
npm install
npm test          # canonical: vitest over NodeContext.layer (+ error mapping, services, schema limits)
npm run test:bun  # second conformance target: the same ExecutionEnv suite over BunContext.layer
npm run build
```

The `ExecutionEnv` conformance suite lives in `test/conformance.ts`, parameterized over the
test framework and platform layer — `test/execution-env.test.ts` (vitest + Node) and
`test-bun/execution-env.test.ts` (bun:test + Bun) are thin instantiations. To certify a new
platform layer (or a custom one like the virtual platform in `examples/05`), add a third.
