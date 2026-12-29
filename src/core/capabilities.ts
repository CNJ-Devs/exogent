import type { AdapterCapabilities, ExecutionMode, ExogentError, TurnInput } from "../contracts/index.js"

export interface CapabilityRequest {
  executionMode?: ExecutionMode
  effort?: string
  midTurnSteer?: boolean
  interactivePermission?: boolean
  nativeCancel?: boolean
  outputSchema?: boolean | TurnInput["outputSchema"]
  ephemeral?: boolean
}

export class UnsupportedCapabilityError extends Error implements ExogentError {
  readonly code = "unsupported_capability"
  readonly retryable = false

  constructor(readonly capability: string) {
    super(`Unsupported capability: ${capability}`)
    this.name = "UnsupportedCapabilityError"
  }
}

/** Validate before constructing a command. Auto only checks feasibility, leaving routing to the caller. */
export function assertCapabilities(capabilities: AdapterCapabilities, request: CapabilityRequest): void {
  const mode = request.executionMode ?? "auto"
  if (mode === "auto" ? !capabilities.oneshot && !capabilities.session : !capabilities[mode]) {
    throw new UnsupportedCapabilityError(mode)
  }
  for (const key of ["midTurnSteer", "interactivePermission", "nativeCancel", "outputSchema", "ephemeral"] as const) {
    if (request[key] && !capabilities[key]) throw new UnsupportedCapabilityError(key)
  }
  if (request.effort !== undefined && !capabilities.supportedEfforts.includes(request.effort)) {
    throw new UnsupportedCapabilityError(`effort=${request.effort}`)
  }
}
