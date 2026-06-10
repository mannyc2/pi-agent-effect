# Examples

Runnable demonstrations of pi-agent-core's harness features through the Effect adapter.
Every example uses pi-ai's **faux provider** (a scripted in-process model), so they run
fully offline — no API keys.

```sh
npm install
npm run example:basic        # 01-basic-agent.ts
npm run example:hooks        # 02-hooks.ts
npm run example:sessions     # 03-session-persistence.ts
npm run example:interrupt    # 04-interruption.ts
npm run example:virtual      # 05-virtual-platform.ts
```

| Example | What it shows |
|---|---|
| `01-basic-agent.ts` | The minimal stack: layer composition, `makeHarness`, an Effect-defined tool (using Effect's `Clock` service), and consuming the harness event `Stream` on a background fiber. |
| `02-hooks.ts` | Mutation hooks vs subscribers: a `tool_call` hook as a permission gate (blocks writes outside a sandbox), a `tool_result` hook that redacts secrets from context, a `context` hook that prunes old messages — and the `events` Stream as the observe-only side. |
| `03-session-persistence.ts` | Durable JSONL transcripts: a conversation survives a "process restart" (rediscovered via `repo.list` from disk), session trees are reconstructed entry-by-entry, and `repo.fork` branches a session. All file I/O flows through the Effect `ExecutionEnv`. |
| `04-interruption.ts` | Structured concurrency against the agent loop: `Effect.timeoutOption` interrupts a slow streaming turn (mapped to `harness.abort()`), the harness stays usable afterwards, and a mid-turn `followUp` queues a continuation turn. |
| `05-virtual-platform.ts` | **No Node platform layer at all.** The `FileSystem` is an in-memory Map (`FileSystem.layerNoop`), the `CommandExecutor` is a synthetic in-process interpreter, and `Path` is `@effect/platform`'s pure POSIX layer. The same agent app code — tools, shell exec, JSONL transcripts — runs unchanged; only the layer composition differs. The template for remote/sandboxed/browser-hosted `ExecutionEnv`s. |
