/**
 * Bun conformance target: the identical ExecutionEnv suite over BunServices.layer.
 * Run with `npm run test:bun` (vitest remains the canonical runner; see test/).
 */
import { describe, expect, it } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { describeExecutionEnv } from "../test/conformance.ts";

describeExecutionEnv("EffectExecutionEnv (BunServices.layer)", BunServices.layer, { describe, it, expect });
