export type TsAsyncMode = "sync" | "async" | "mixed"

export interface TsParamDescriptor {
  optional: boolean
  rest: boolean
  type: string
}

export interface TsCallSignature {
  minArgs: number
  maxArgs: number | null
  isAsync: boolean
  asyncMode: TsAsyncMode
  params: TsParamDescriptor[]
  returnType: string
}

export interface TsConstructSignature {
  minArgs: number
  maxArgs: number | null
  params: TsParamDescriptor[]
}

export interface TsPropertyDescriptor {
  optional: boolean
  signatures?: TsCallSignature[]
}

export interface TsSymbolRecord {
  kind: "function" | "class" | "interface" | "type" | "enum" | "variable" | "namespace"
  hasValue: boolean
  signatures?: TsCallSignature[]
  constructors?: TsConstructSignature[]
  methods?: Record<string, TsPropertyDescriptor>
  properties?: Record<string, TsPropertyDescriptor>
  staticMethods?: Record<string, TsPropertyDescriptor>
  staticProperties?: Record<string, TsPropertyDescriptor>
  members?: string[] | Record<string, TsSymbolRecord>
  unionMembers?: string[]
  discriminant?: string
  variants?: Record<string, { properties: Record<string, TsPropertyDescriptor> }>
  type?: string
}

export interface PyParamDescriptor {
  name: string
  kind: "posonly" | "pos_or_kw" | "kwonly"
  hasDefault: boolean
}

export interface PyFunctionSignature {
  isAsync: boolean
  params: PyParamDescriptor[]
  minPosArgs: number
  maxPosArgs: number | null
  requiredKwOnlyArgs: string[]
  acceptedArgs: string[]
  hasVarArgs: boolean
  hasKwargs: boolean
}

export interface PyFieldDescriptor {
  optional: boolean
}

export interface PySymbolRecord {
  kind: "function" | "async_function" | "class" | "variable"
  isAsync?: boolean
  params?: PyParamDescriptor[]
  minPosArgs?: number
  maxPosArgs?: number | null
  requiredKwOnlyArgs?: string[]
  acceptedArgs?: string[]
  hasVarArgs?: boolean
  hasKwargs?: boolean
  isTypedDict?: boolean
  isDataclass?: boolean
  constructor?: PyFunctionSignature | Function
  methods?: Record<string, PyFunctionSignature>
  fields?: Record<string, PyFieldDescriptor>
  properties?: string[]
  members?: string[]
  unionMembers?: string[]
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
export function validateApiSurface(surface: unknown, label?: string): string[]
export function compareApiSurfaces(baseline: ApiSurface, current: ApiSurface): ApiComparisonResult
export function runCheckApiCompat(options?: CheckApiCompatOptions): CheckApiCompatResult
