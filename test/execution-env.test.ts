import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "vitest";
import { describeExecutionEnv } from "./conformance.ts";

describeExecutionEnv("EffectExecutionEnv (NodeServices.layer)", NodeServices.layer, { describe, it, expect });
