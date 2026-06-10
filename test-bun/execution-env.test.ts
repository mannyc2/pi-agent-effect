/**
 * Bun conformance target: the identical ExecutionEnv suite over BunContext.layer.
 * Run with `npm run test:bun` (vitest remains the canonical runner; see test/).
 */
import { describe, expect, it } from "bun:test";
import { BunContext } from "@effect/platform-bun";
import { describeExecutionEnv } from "../test/conformance.ts";

describeExecutionEnv("EffectExecutionEnv (BunContext.layer)", BunContext.layer, { describe, it, expect });
