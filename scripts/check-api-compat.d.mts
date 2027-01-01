export type TsAsyncMode = "sync" | "async" | "mixed"

export interface TsTypeParamDescriptor {
  name: string
  constraint: string | null
  default: string | null
}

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
  typeParams?: TsTypeParamDescriptor[]
}

export interface TsConstructSignature {
  minArgs: number
  maxArgs: number | null
  params: TsParamDescriptor[]
  typeParams?: TsTypeParamDescriptor[]
}

export interface TsPropertyDescriptor {
  optional: boolean
  readonly: boolean
  type: string
  signatures?: TsCallSignature[]
}

export interface TsSymbolRecord {
  kind: "function" | "class" | "interface" | "type" | "enum" | "variable" | "namespace"
  hasValue: boolean
  cycle?: boolean
  typeParams?: TsTypeParamDescriptor[]
  signatures?: TsCallSignature[]
  constructors?: TsConstructSignature[]
  methods?: Record<string, TsPropertyDescriptor>
  properties?: Record<string, TsPropertyDescriptor>
  staticMethods?: Record<string, TsPropertyDescriptor>
  staticProperties?: Record<string, TsPropertyDescriptor>
  members?: string[] | Record<string, TsSymbolRecord>
  extraMembers?: string[]
  unionMembers?: string[]
  discriminant?: string
  variants?: Record<string, { properties: Record<string, TsPropertyDescriptor> }>
  type?: string
}

export type PyExecMode = "sync" | "async" | "generator" | "async_generator"

export interface PyParamDescriptor {
  name: string
  kind: "posonly" | "pos_or_kw" | "kwonly"
  hasDefault: boolean
}

export interface PyFunctionSignature {
  execMode: PyExecMode
  isAsync: boolean
  params: PyParamDescriptor[]
  minPosArgs: number
  maxPosArgs: number | null
  requiredKwOnlyArgs: string[]
  acceptedArgs: string[]
  hasVarArgs: boolean
  hasKwargs: boolean
  missingReceiver?: boolean
}

export interface PyFieldDescriptor {
  optional: boolean
}

export interface PyPropertyDescriptor {
  execMode: PyExecMode
  invalidGetter?: boolean
}

export interface PySymbolRecord {
  kind: "function" | "async_function" | "class" | "variable"
  execMode?: PyExecMode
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
  properties?: Record<string, PyPropertyDescriptor>
  members?: string[]
  unionMembers?: string[]
}

export interface ApiSurface {
  schemaVersion: number
  typescript: Record<string, Record<string, TsSymbolRecord>>
  typescriptConditions: Record<string, string[]>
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
