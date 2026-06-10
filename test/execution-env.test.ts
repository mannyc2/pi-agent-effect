import { NodeContext } from "@effect/platform-node";
import { describe, expect, it } from "vitest";
import { describeExecutionEnv } from "./conformance.ts";

describeExecutionEnv("EffectExecutionEnv (NodeContext.layer)", NodeContext.layer, { describe, it, expect });
