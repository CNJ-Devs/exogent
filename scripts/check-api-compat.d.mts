export interface TsCallSignature {
  minArgs: number
  maxArgs: number | null
  isAsync: boolean
  returnType: string
}

export interface TsConstructSignature {
  minArgs: number
  maxArgs: number | null
}

export interface TsPropertyDescriptor {
  optional: boolean
  signatures?: TsCallSignature[]
}

export interface TsSymbolRecord {
  kind: "function" | "class" | "interface" | "type" | "enum" | "variable" | "namespace"
  signatures?: TsCallSignature[]
  constructors?: TsConstructSignature[]
  methods?: Record<string, TsPropertyDescriptor>
  properties?: Record<string, TsPropertyDescriptor>
  staticMethods?: Record<string, TsPropertyDescriptor>
  staticProperties?: Record<string, TsPropertyDescriptor>
  members?: string[] | Record<string, TsSymbolRecord>
  discriminant?: string
  variants?: Record<string, { properties: Record<string, TsPropertyDescriptor> }>
  type?: string
}

export interface PyFunctionSignature {
  isAsync: boolean
  minPosArgs: number
  maxPosArgs: number | null
  requiredKwOnlyArgs: string[]
  acceptedArgs: string[]
  hasKwargs: boolean
}

export interface PyFieldDescriptor {
  optional: boolean
}

export interface PySymbolRecord {
  kind: "function" | "async_function" | "class" | "variable"
  isAsync?: boolean
  minPosArgs?: number
  maxPosArgs?: number | null
  requiredKwOnlyArgs?: string[]
  acceptedArgs?: string[]
  hasKwargs?: boolean
  methods?: Record<string, PyFunctionSignature>
  fields?: Record<string, PyFieldDescriptor>
  members?: string[]
}

export interface ApiSurface {
  schemaVersion: number
  typescript: Record<string, Record<string, TsSymbolRecord>>
  python: Record<string, Record<string, PySymbolRecord>>
}

export interface ApiComparisonResult {
  ok: boolean
  breaking: string[]
  additive: string[]
}

export interface CheckApiCompatOptions {
  repoRoot?: string
  baselinePath?: string
  update?: boolean
  allowBreaking?: boolean
}

export interface CheckApiCompatResult {
  ok: boolean
  updated: boolean
  breaking: string[]
  additive: string[]
  surface: ApiSurface
  baselinePath: string
  elapsedMs: number
  error?: string
}

export function extractTsApiSurface(repoRoot?: string): Record<string, Record<string, TsSymbolRecord>>
export function extractPythonApiSurface(repoRoot?: string): Record<string, Record<string, PySymbolRecord>>
export function extractApiSurface(repoRoot?: string): ApiSurface
export function compareApiSurfaces(baseline: ApiSurface, current: ApiSurface): ApiComparisonResult
export function runCheckApiCompat(options?: CheckApiCompatOptions): CheckApiCompatResult
