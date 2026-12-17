import { StateSchema } from "@langchain/langgraph";

import { ModelProfileStateFields } from "../models/agent-schema.js";
import { PersistedTelemetryStateSchema } from "./schema.js";

/**
 * Telemetry middleware state. Profile fields are declared here as well so
 * LangGraph passes them into telemetry hook nodes as inputs; the graph keeps a
 * single LastValue channel for each shared field.
 */
export const TelemetryState = new StateSchema({
  ...ModelProfileStateFields,
  telemetryState: PersistedTelemetryStateSchema.optional(),
});
export type TelemetryStateType = typeof TelemetryState.State;
export type TelemetryStateUpdate = typeof TelemetryState.Update;
