import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

const SCHEMA_VERSION = 1
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = resolve(SCRIPT_DIR, "..")

const VALID_TS_KINDS = new Set(["function", "class", "interface", "type", "enum", "variable", "namespace"])
const VALID_PY_KINDS = new Set(["function", "async_function", "class", "variable"])
const VALID_ASYNC_MODES = new Set(["sync", "async", "mixed"])
const VALID_PY_PARAM_KINDS = new Set(["posonly", "pos_or_kw", "kwonly"])

const BUILTIN_NON_PLAIN_OBJECT_NAMES = new Set([
  "Array",
  "ArrayBuffer",
  "BigInt64Array",
  "BigUint64Array",
  "Boolean",
  "Buffer",
  "DataView",
  "Date",
  "Error",
  "Float32Array",
  "Float64Array",
  "Function",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "Map",
  "Number",
  "Promise",
  "PromiseLike",
  "ReadonlyArray",
  "ReadonlyMap",
  "ReadonlySet",
  "RegExp",
  "Set",
  "SharedArrayBuffer",
  "String",
  "Symbol",
  "Uint8Array",
  "Uint8ClampedArray",
  "Uint16Array",
  "Uint32Array",
  "URL",
  "URLSearchParams",
  "WeakMap",
  "WeakSet",
])

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (isPlainObject(value)) {
    const out = {}
    for (const key of Object.keys(value).sort(asciiCompare)) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key])
    }
    return out
  }
  return value
}

function loadTsBuildConfig(repoRoot) {
  const buildConfigPath = join(repoRoot, "tsconfig.build.json")
  const defaultConfigPath = join(repoRoot, "tsconfig.json")
  const configPath = existsSync(buildConfigPath)
    ? buildConfigPath
    : existsSync(defaultConfigPath)
      ? defaultConfigPath
      : null

  if (!configPath) {
    throw new Error(`Missing tsconfig.build.json (or tsconfig.json) in ${repoRoot}`)
  }

  const read = ts.readConfigFile(configPath, ts.sys.readFile)
  if (read.error) {
    const msg = ts.flattenDiagnosticMessageText(read.error.messageText, "\n")
    throw new Error(`Failed to read ${configPath}: ${msg}`)
  }
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, repoRoot, undefined, configPath)
  if (parsed.errors.length > 0) {
    const msg = parsed.errors.map(err => ts.flattenDiagnosticMessageText(err.messageText, "\n")).join("; ")
    throw new Error(`Failed to parse ${configPath}: ${msg}`)
  }

  const fileNames = parsed.fileNames.map(f => resolve(f)).sort(asciiCompare)
  const fileSet = new Set(fileNames)
  const rootDir = resolve(repoRoot, parsed.options.rootDir ?? "src")
  const outDir = resolve(repoRoot, parsed.options.outDir ?? "dist")

  return {
    configPath,
    fileNames,
    fileSet,
    rootDir,
    outDir,
    options: { ...parsed.options, noEmit: true, skipLibCheck: true },
  }
}

function collectExportTargets(entry, out = []) {
  if (typeof entry === "string") {
    out.push({ condition: "default", target: entry })
    return out
  }
  if (isPlainObject(entry)) {
    const priority = ["types", "import", "default", "node", "require"]
    const keys = [
      ...priority.filter(k => Object.hasOwn(entry, k)),
      ...Object.keys(entry).filter(k => !priority.includes(k)).sort(asciiCompare),
    ]
    for (const key of keys) {
      const val = entry[key]
      if (typeof val === "string") out.push({ condition: key, target: val })
      else if (isPlainObject(val)) collectExportTargets(val, out)
    }
  }
  return out
}

function mapExportTargetToSource(repoRoot, subpath, condition, target, buildConfig) {
  if (target.includes("*")) {
    throw new Error(`Unsupported wildcard TypeScript export subpath "${subpath}" (${condition} -> "${target}")`)
  }

  const absTarget = resolve(repoRoot, target)
  const relFromOut = relative(buildConfig.outDir, absTarget)
  const relFromRoot = relative(buildConfig.rootDir, absTarget)
  const relFromSrc = relative(resolve(repoRoot, "src"), absTarget)

  let rel = null
  let baseDir = null
  if (relFromOut && !relFromOut.startsWith("..") && !isAbsolute(relFromOut)) {
    rel = relFromOut
    baseDir = buildConfig.rootDir
  } else if (relFromRoot && !relFromRoot.startsWith("..") && !isAbsolute(relFromRoot)) {
    rel = relFromRoot
    baseDir = buildConfig.rootDir
  } else if (relFromSrc && !relFromSrc.startsWith("..") && !isAbsolute(relFromSrc)) {
    rel = relFromSrc
    baseDir = resolve(repoRoot, "src")
  }

  if (!rel || !baseDir) {
    throw new Error(
      `Export subpath "${subpath}" (${condition} -> "${target}") does not map under outDir (${buildConfig.outDir}) or rootDir (${buildConfig.rootDir}).`,
    )
  }

  const normalizedRel = rel.split(sep).join("/")
  const stripped = normalizedRel.replace(/(?:\.d\.mts|\.d\.cts|\.d\.ts|\.mjs|\.cjs|\.js|\.mts|\.cts|\.ts|\.tsx)$/, "")
  if (stripped === normalizedRel) {
    throw new Error(`Export subpath "${subpath}" (${condition} -> "${target}") has an unsupported target extension.`)
  }

  const candidates = normalizedRel.endsWith(".d.mts") || normalizedRel.endsWith(".mjs") || normalizedRel.endsWith(".mts")
    ? [join(baseDir, `${stripped}.mts`), join(baseDir, `${stripped}.ts`)]
    : normalizedRel.endsWith(".d.cts") || normalizedRel.endsWith(".cjs") || normalizedRel.endsWith(".cts")
      ? [join(baseDir, `${stripped}.cts`), join(baseDir, `${stripped}.ts`)]
      : [join(baseDir, `${stripped}.ts`), join(baseDir, `${stripped}.tsx`), join(baseDir, `${stripped}.mts`)]

  const hit = candidates.find(candidate => existsSync(candidate))
  if (!hit) {
    throw new Error(
      `Export subpath "${subpath}" (${condition} -> "${target}") could not be resolved to a TypeScript source file (checked: ${candidates.join(", ")}).`,
    )
  }

  const resolvedPath = resolve(hit)
  if (!buildConfig.fileSet.has(resolvedPath)) {
    throw new Error(
      `Export subpath "${subpath}" (${condition} -> "${target}") resolves to ${resolvedPath}, which is not included in ${buildConfig.configPath}.`,
    )
  }

  return resolvedPath
}

function resolveExportSubpaths(repoRoot, buildConfig) {
  const pkgPath = join(repoRoot, "package.json")
  if (!existsSync(pkgPath)) {
    throw new Error(`Missing package.json at ${pkgPath}`)
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
  const exportsField = pkg.exports

  let exportsMap
  if (typeof exportsField === "string") {
    exportsMap = { ".": exportsField }
  } else if (isPlainObject(exportsField)) {
    const keys = Object.keys(exportsField)
    if (keys.length === 0) return []
    const isSubpathMap = keys.every(k => k.startsWith("."))
    exportsMap = isSubpathMap ? exportsField : { ".": exportsField }
  } else {
    return []
  }

  const resolved = []
  const subpaths = Object.keys(exportsMap).sort(asciiCompare)
  for (const subpath of subpaths) {
    const entry = exportsMap[subpath]
    if (entry === null || entry === undefined) continue
    const targets = collectExportTargets(entry)
    if (targets.length === 0) continue

    // Skip non-TS JSON exports (including wildcard .json exports like "./schemas/*.json").
    if (subpath.endsWith(".json") || targets.every(t => t.target.endsWith(".json"))) {
      continue
    }

    const nonJsonTargets = targets.filter(t => !t.target.endsWith(".json"))
    if (nonJsonTargets.length === 0) continue

    // Validate EVERY declared target (types, import, default, etc.) and require they resolve to the SAME build-included source file.
    const resolvedByCondition = []
    for (const { condition, target } of nonJsonTargets) {
      const sourcePath = mapExportTargetToSource(repoRoot, subpath, condition, target, buildConfig)
      resolvedByCondition.push({ condition, target, sourcePath })
    }

    const canonicalSource = resolvedByCondition[0].sourcePath
    for (const item of resolvedByCondition.slice(1)) {
      if (item.sourcePath !== canonicalSource) {
        throw new Error(
          `Export subpath "${subpath}" has inconsistent targets: ${resolvedByCondition[0].condition} ("${resolvedByCondition[0].target}" -> ${canonicalSource}) != ${item.condition} ("${item.target}" -> ${item.sourcePath}).`,
        )
      }
    }

    resolved.push({ subpath, sourcePath: canonicalSource })
  }

  return resolved
}

function classifyAsyncMode(checker, type, seen = new Set()) {
  if (!type || seen.has(type)) return "sync"
  seen.add(type)

  if (type.flags & ts.TypeFlags.Never) return "never"

  if (type.isUnion()) {
    const modes = new Set()
    for (const constituent of type.types) {
      const mode = classifyAsyncMode(checker, constituent, new Set(seen))
      if (mode !== "never") modes.add(mode)
    }
    if (modes.size === 0) return "sync"
    if (modes.has("mixed")) return "mixed"
    if (modes.has("async") && modes.has("sync")) return "mixed"
    return modes.has("async") ? "async" : "sync"
  }

  if (type.isIntersection()) {
    return type.types.some(constituent => classifyAsyncMode(checker, constituent, new Set(seen)) === "async")
      ? "async"
      : "sync"
  }

  if (type.flags & ts.TypeFlags.TypeParameter) {
    const constraint = checker.getBaseConstraintOfType(type)
    return constraint ? classifyAsyncMode(checker, constraint, new Set(seen)) : "sync"
  }

  const symName = type.symbol?.getName() ?? type.aliasSymbol?.getName()
  if (symName === "Promise" || symName === "PromiseLike") {
    return "async"
  }

  const target = /** @type {any} */ (type).target
  if (target && target !== type && classifyAsyncMode(checker, target, new Set(seen)) === "async") {
    return "async"
  }

  if (type.isClassOrInterface()) {
    const bases = checker.getBaseTypes(type) ?? []
    if (bases.some(base => classifyAsyncMode(checker, base, new Set(seen)) === "async")) {
      return "async"
    }
  }

  return "sync"
}

function sanitizeTypeString(raw) {
  return raw
    .replace(/import\("[^"]+"\)\./g, "")
    .replace(/\s+/g, " ")
    .trim()
}

function formatType(checker, type) {
  return sanitizeTypeString(
    checker.typeToString(
      type,
      undefined,
      ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
    ),
  )
}

function expandTupleRestParameter(checker, tupleType, outParams, state, seen = new Set()) {
  if (seen.has(tupleType)) {
    state.hasUnboundedRest = true
    outParams.push({ optional: false, rest: true, type: formatType(checker, tupleType) })
    return
  }
  seen.add(tupleType)

  const target = /** @type {ts.TupleType} */ (/** @type {any} */ (tupleType).target ?? tupleType)
  const elementFlags = target.elementFlags ?? []
  const typeArgs = checker.getTypeArguments(/** @type {ts.TypeReference} */ (tupleType))

  for (let i = 0; i < elementFlags.length; i++) {
    const flag = elementFlags[i]
    const elemType = typeArgs[i]
    if (flag & ts.ElementFlags.Rest) {
      state.hasUnboundedRest = true
      const elemStr = elemType ? formatType(checker, elemType) : "unknown"
      const arrayStr = elemStr.includes("|") || elemStr.includes("&") || elemStr.includes("=>")
        ? `(${elemStr})[]`
        : `${elemStr}[]`
      outParams.push({ optional: false, rest: true, type: arrayStr })
    } else if (flag & ts.ElementFlags.Variadic) {
      if (elemType && checker.isTupleType(elemType)) {
        expandTupleRestParameter(checker, elemType, outParams, state, new Set(seen))
      } else {
        state.hasUnboundedRest = true
        outParams.push({ optional: false, rest: true, type: elemType ? formatType(checker, elemType) : "unknown[]" })
      }
    } else if (flag & ts.ElementFlags.Optional) {
      state.positionalCount++
      outParams.push({ optional: true, rest: false, type: elemType ? formatType(checker, elemType) : "unknown" })
    } else {
      // Required element
      if (state.hasUnboundedRest) {
        state.trailingRequiredAfterRest++
      } else {
        state.positionalCount++
        state.minArgs = state.positionalCount
      }
      outParams.push({ optional: false, rest: false, type: elemType ? formatType(checker, elemType) : "unknown" })
    }
  }
}

function extractCallSignature(checker, sig, anchorNode) {
  const sigParams = sig.getParameters()
  const params = []
  const state = {
    hasUnboundedRest: false,
    positionalCount: 0,
    minArgs: 0,
    trailingRequiredAfterRest: 0,
  }

  for (const param of sigParams) {
    const decl = param.valueDeclaration ?? param.declarations?.[0] ?? anchorNode
    const isRest = Boolean(decl && ts.isParameter(decl) && decl.dotDotDotToken)
    const paramType = checker.getTypeOfSymbolAtLocation(param, decl)

    if (isRest) {
      if (checker.isTupleType(paramType)) {
        expandTupleRestParameter(checker, paramType, params, state)
      } else {
        state.hasUnboundedRest = true
        params.push({ optional: false, rest: true, type: formatType(checker, paramType) })
      }
      continue
    }

    const isOptional = Boolean(param.flags & ts.SymbolFlags.Optional)
      || Boolean(decl && ts.isParameter(decl) && (decl.questionToken || decl.initializer))
    state.positionalCount++
    if (!isOptional) {
      state.minArgs = state.positionalCount
    }
    params.push({
      optional: isOptional,
      rest: false,
      type: formatType(checker, paramType),
    })
  }

  const minArgs = state.minArgs + state.trailingRequiredAfterRest
  const maxArgs = state.hasUnboundedRest ? null : state.positionalCount
  const returnType = sig.getReturnType()
  const rawMode = classifyAsyncMode(checker, returnType)
  const asyncMode = rawMode === "never" ? "sync" : rawMode

  return {
    minArgs,
    maxArgs,
    isAsync: asyncMode === "async",
    asyncMode,
    params,
    returnType: formatType(checker, returnType),
  }
}

function signatureKey(sig, includeReturn = true) {
  const paramsKey = (sig.params ?? []).map(p => `${p.rest ? "..." : ""}${p.optional ? "?" : ""}:${p.type}`).join(",")
  return includeReturn
    ? `${sig.asyncMode}|${sig.minArgs}|${sig.maxArgs}|(${paramsKey})=>${sig.returnType}`
    : `${sig.minArgs}|${sig.maxArgs}|(${paramsKey})`
}

function sortAndDedupeSignatures(signatures, includeReturn = true) {
  const sorted = [...signatures].sort((a, b) => {
    if (includeReturn && a.asyncMode !== b.asyncMode) return asciiCompare(a.asyncMode, b.asyncMode)
    if (a.minArgs !== b.minArgs) return a.minArgs - b.minArgs
    const aMax = a.maxArgs === null ? Number.POSITIVE_INFINITY : a.maxArgs
    const bMax = b.maxArgs === null ? Number.POSITIVE_INFINITY : b.maxArgs
    if (aMax !== bMax) return aMax - bMax
    return asciiCompare(signatureKey(a, includeReturn), signatureKey(b, includeReturn))
  })
  const deduped = []
  const seen = new Set()
  for (const sig of sorted) {
    const key = signatureKey(sig, includeReturn)
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push(sig)
    }
  }
  return deduped
}

function extractCallSignaturesOfType(checker, type, anchorNode) {
  const nonNullable = checker.getNonNullableType(type)
  const sigs = checker.getSignaturesOfType(nonNullable, ts.SignatureKind.Call)
  if (sigs.length === 0) return []
  return sortAndDedupeSignatures(sigs.map(sig => extractCallSignature(checker, sig, anchorNode)), true)
}

function extractConstructSignaturesOfType(checker, type, anchorNode) {
  const sigs = checker.getSignaturesOfType(type, ts.SignatureKind.Construct)
  const mapped = sigs.map(sig => {
    const full = extractCallSignature(checker, sig, anchorNode)
    return { minArgs: full.minArgs, maxArgs: full.maxArgs, params: full.params }
  })
  return sortAndDedupeSignatures(mapped, false)
}

function isNonPublicMember(prop) {
  const name = prop.getName()
  if (name.startsWith("#")) return true
  const decls = prop.getDeclarations() ?? []
  for (const decl of decls) {
    if (ts.canHaveModifiers(decl)) {
      const mods = ts.getCombinedModifierFlags(decl)
      if (mods & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) return true
    }
  }
  return false
}

function formatPropertyName(prop) {
  const name = prop.getName()
  if (name.startsWith("__@")) {
    const cleaned = name.slice(3).replace(/@\d+$/, "")
    return `[Symbol.${cleaned}]`
  }
  return name
}

function isExternalOrDefaultLibraryOnlySymbol(program, sym) {
  const decls = sym.getDeclarations() ?? []
  if (decls.length === 0) return false
  return decls.every(decl => {
    const sf = decl.getSourceFile()
    return program.isSourceFileDefaultLibrary(sf) || program.isSourceFileFromExternalLibrary(sf)
  })
}

function extractObjectProperties(checker, type, anchorNode, options = {}) {
  const { excludeDefaultLibrary = false, program = null } = options
  const props = checker.getPropertiesOfType(type)
  const out = {}
  const entries = []

  for (const prop of props) {
    if (isNonPublicMember(prop)) continue
    if (excludeDefaultLibrary && program && isExternalOrDefaultLibraryOnlySymbol(program, prop)) continue
    const name = formatPropertyName(prop)
    const optional = Boolean(prop.flags & ts.SymbolFlags.Optional)
    const propAnchor = prop.valueDeclaration ?? prop.declarations?.[0] ?? anchorNode
    const propType = checker.getTypeOfSymbolAtLocation(prop, propAnchor)
    const signatures = extractCallSignaturesOfType(checker, propType, propAnchor)
    const desc = signatures.length > 0 ? { optional, signatures } : { optional }
    entries.push([name, desc])
  }

  entries.sort(([a], [b]) => asciiCompare(a, b))
  for (const [name, desc] of entries) {
    out[name] = desc
  }
  return out
}

function isLiteralConstituent(type) {
  return Boolean(
    type.flags & (
      ts.TypeFlags.StringLiteral
      | ts.TypeFlags.NumberLiteral
      | ts.TypeFlags.BigIntLiteral
      | ts.TypeFlags.BooleanLiteral
      | ts.TypeFlags.Null
      | ts.TypeFlags.Undefined
    ),
  )
}

function extractLiteralMembers(checker, type) {
  if (type.isUnion()) {
    if (type.types.length > 0 && type.types.every(isLiteralConstituent)) {
      const members = type.types.map(t => formatType(checker, t)).sort(asciiCompare)
      return [...new Set(members)]
    }
    return null
  }
  if (isLiteralConstituent(type)) {
    return [formatType(checker, type)]
  }
  return null
}

function extractUnionMembers(checker, type, visited = new Set()) {
  if (!type || !type.isUnion() || visited.has(type)) return null
  visited.add(type)

  const members = new Set()
  let hasFalse = false
  let hasTrue = false

  function collect(constituent) {
    if (!constituent) return
    if (constituent.flags & ts.TypeFlags.BooleanLiteral) {
      const str = formatType(checker, constituent)
      if (str === "false") hasFalse = true
      else if (str === "true") hasTrue = true
      else members.add(str)
      return
    }
    if (constituent.isUnion() && !visited.has(constituent)) {
      visited.add(constituent)
      for (const inner of constituent.types) collect(inner)
      return
    }
    members.add(formatType(checker, constituent))
  }

  for (const constituent of type.types) {
    collect(constituent)
  }

  if (hasFalse && hasTrue) {
    members.add("boolean")
  } else {
    if (hasFalse) members.add("false")
    if (hasTrue) members.add("true")
  }

  return [...members].sort(asciiCompare)
}

function extractDiscriminatedUnion(checker, type, anchorNode) {
  if (!type.isUnion() || type.types.length < 2) return null
  if (!type.types.every(t => Boolean(t.flags & ts.TypeFlags.Object) && !checker.isArrayType(t) && !checker.isTupleType(t))) {
    return null
  }

  const branchPropMaps = type.types.map(branch => {
    const map = new Map()
    for (const prop of checker.getPropertiesOfType(branch)) {
      if (isNonPublicMember(prop)) continue
      map.set(prop.getName(), prop)
    }
    return { branch, map }
  })

  const firstKeys = [...branchPropMaps[0].map.keys()].sort(asciiCompare)
  const candidateKeys = firstKeys.filter(key => branchPropMaps.every(({ map }) => map.has(key)))

  for (const key of candidateKeys) {
    const tags = []
    let valid = true
    for (const { map } of branchPropMaps) {
      const prop = map.get(key)
      if (prop.flags & ts.SymbolFlags.Optional) {
        valid = false
        break
      }
      const propAnchor = prop.valueDeclaration ?? prop.declarations?.[0] ?? anchorNode
      const propType = checker.getTypeOfSymbolAtLocation(prop, propAnchor)
      if (!isLiteralConstituent(propType)) {
        valid = false
        break
      }
      tags.push(formatType(checker, propType))
    }
    if (valid && new Set(tags).size === tags.length) {
      const variants = {}
      const pairs = tags.map((tag, idx) => [tag, branchPropMaps[idx].branch]).sort(([a], [b]) => asciiCompare(a, b))
      for (const [tag, branch] of pairs) {
        variants[tag] = {
          properties: extractObjectProperties(checker, branch, anchorNode),
        }
      }
      return {
        discriminant: key,
        members: pairs.map(([tag]) => tag),
        variants,
      }
    }
  }

  return null
}

function unwrapExpression(expr) {
  let cur = expr
  while (cur) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression
    } else if (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)) {
      cur = cur.expression
    } else {
      break
    }
  }
  return cur
}

function getObjectLiteralPropertyName(checker, nameNode) {
  if (!nameNode) return null
  if (
    ts.isIdentifier(nameNode)
    || ts.isStringLiteral(nameNode)
    || ts.isNumericLiteral(nameNode)
    || ts.isNoSubstitutionTemplateLiteral(nameNode)
  ) {
    return nameNode.text
  }
  if (ts.isComputedPropertyName(nameNode)) {
    const expr = nameNode.expression
    if (ts.isStringLiteral(expr) || ts.isNumericLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return expr.text
    }
    const keyType = checker.getTypeAtLocation(expr)
    if (keyType.isStringLiteral()) return keyType.value
    if (keyType.isNumberLiteral()) return String(keyType.value)
    if (keyType.flags & ts.TypeFlags.UniqueESSymbol) {
      const symName = keyType.symbol?.getName() ?? "symbol"
      return `[Symbol.${symName}]`
    }
  }
  return null
}

function extractConstObjectLiteralProperties(checker, objLiteral, declaredType, anchorNode) {
  const entries = new Map()

  for (const prop of objLiteral.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const spreadType = checker.getTypeAtLocation(prop.expression)
      const spreadProps = extractObjectProperties(checker, spreadType, prop)
      for (const [k, v] of Object.entries(spreadProps)) {
        entries.set(k, v)
      }
      continue
    }

    const name = getObjectLiteralPropertyName(checker, prop.name)
    if (!name) continue

    const declaredProp = declaredType ? checker.getPropertyOfType(declaredType, name) : undefined
    let declaredSigs = []
    if (declaredProp) {
      const declAnchor = declaredProp.valueDeclaration ?? declaredProp.declarations?.[0] ?? anchorNode
      const declaredPropType = checker.getTypeOfSymbolAtLocation(declaredProp, declAnchor)
      declaredSigs = extractCallSignaturesOfType(checker, declaredPropType, declAnchor)
    }

    let implSigs = []
    if (ts.isMethodDeclaration(prop)) {
      const implSig = checker.getSignatureFromDeclaration(prop)
      if (implSig) implSigs = [extractCallSignature(checker, implSig, prop)]
    } else if (ts.isPropertyAssignment(prop)) {
      const initType = checker.getTypeAtLocation(prop.initializer)
      implSigs = extractCallSignaturesOfType(checker, initType, prop.initializer)
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      const initType = checker.getTypeAtLocation(prop.name)
      implSigs = extractCallSignaturesOfType(checker, initType, prop.name)
    }

    let finalSigs = []
    if (declaredSigs.length > 0 && implSigs.length > 0) {
      // Preserve caller-visible parameter signature from the declared interface type (e.g. OneshotCliAdapter)
      // while reflecting the actual runtime async/sync return behavior of the implementation.
      const implMode = implSigs[0].asyncMode
      const declMode = declaredSigs[0].asyncMode
      finalSigs = implMode === declMode
        ? declaredSigs
        : declaredSigs.map(s => ({ ...s, asyncMode: implMode, isAsync: implMode === "async" }))
    } else if (implSigs.length > 0) {
      finalSigs = implSigs
    } else if (declaredSigs.length > 0) {
      finalSigs = declaredSigs
    }

    entries.set(name, finalSigs.length > 0 ? { optional: false, signatures: finalSigs } : { optional: false })
  }

  const out = {}
  for (const key of [...entries.keys()].sort(asciiCompare)) {
    out[key] = entries.get(key)
  }
  return out
}

function isPlainObjectType(checker, type) {
  if (!type || !(type.flags & ts.TypeFlags.Object)) return false
  if (checker.isArrayType(type) || checker.isTupleType(type)) return false
  const symName = type.symbol?.getName()
  if (symName && BUILTIN_NON_PLAIN_OBJECT_NAMES.has(symName)) return false
  return true
}

/**
 * Compute the set of export names that have a live runtime value binding on `sourceFile`.
 * Handles `export type { x }`, `export { type x }`, `import type { x }; export { x }`,
 * `export type * as ns`, and `export type * from "..."`.
 */
function collectRuntimeExportNames(checker, sourceFile, seenFiles = new Set()) {
  if (!sourceFile || seenFiles.has(sourceFile)) return new Set()
  seenFiles.add(sourceFile)

  const runtimeNames = new Set()
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile)
  if (!moduleSymbol) return runtimeNames

  // 1. Collect explicit non-type-only local declarations and named/namespace exports declared in sourceFile.
  const explicitNonTypeOnly = new Set()
  const starValueModules = []

  for (const stmt of sourceFile.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue
      if (stmt.exportClause) {
        if (ts.isNamedExports(stmt.exportClause)) {
          for (const spec of stmt.exportClause.elements) {
            if (!spec.isTypeOnly) explicitNonTypeOnly.add(spec.name.text)
          }
        } else if (ts.isNamespaceExport(stmt.exportClause)) {
          explicitNonTypeOnly.add(stmt.exportClause.name.text)
        }
      } else if (stmt.moduleSpecifier) {
        const modSym = checker.getSymbolAtLocation(stmt.moduleSpecifier)
        const targetSf = modSym?.valueDeclaration && ts.isSourceFile(modSym.valueDeclaration)
          ? modSym.valueDeclaration
          : modSym?.declarations?.find(ts.isSourceFile)
        if (targetSf) starValueModules.push(targetSf)
      }
    } else if (ts.isExportAssignment(stmt)) {
      explicitNonTypeOnly.add("default")
    }
  }

  for (const rawSym of checker.getExportsOfModule(moduleSymbol)) {
    const name = rawSym.getName()
    const targetSym = (rawSym.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(rawSym) : rawSym
    const targetHasValue = Boolean(targetSym.flags & ts.SymbolFlags.Value)
    if (!targetHasValue) continue

    // Type-only alias declaration (covers `export type { x }`, `export { type x }`, `import type { x }; export { x }`).
    const typeOnlyDecl = typeof checker.getTypeOnlyAliasDeclaration === "function"
      ? checker.getTypeOnlyAliasDeclaration(rawSym)
      : undefined
    if (typeOnlyDecl) continue

    // Check if declared directly in this source file (e.g. `export function foo`, `export const x`, `export class C`).
    const declaredInThisFile = (rawSym.declarations ?? []).some(d => d.getSourceFile() === sourceFile)
    if (declaredInThisFile) {
      // If it's an ExportSpecifier/NamespaceExport, require it wasn't type-only.
      const isExportClauseDecl = (rawSym.declarations ?? []).every(
        d => ts.isExportSpecifier(d) || ts.isNamespaceExport(d),
      )
      if (!isExportClauseDecl || explicitNonTypeOnly.has(name)) {
        runtimeNames.add(name)
      }
    } else if (explicitNonTypeOnly.has(name)) {
      runtimeNames.add(name)
    }
  }

  // 2. Include runtime exports re-exported via non-type-only `export * from "..."`.
  for (const targetSf of starValueModules) {
    for (const name of collectRuntimeExportNames(checker, targetSf, seenFiles)) {
      runtimeNames.add(name)
    }
  }

  return runtimeNames
}

function extractTsSymbol(program, checker, rawSym, sourceFile, runtimeExportNames) {
  const exportedName = rawSym.getName()
  let sym = rawSym
  if (sym.flags & ts.SymbolFlags.Alias) {
    sym = checker.getAliasedSymbol(sym)
  }
  const hasValue = runtimeExportNames.has(exportedName)
  const anchorNode = sym.valueDeclaration ?? sym.declarations?.[0] ?? sourceFile

  // 1. Enum
  if (sym.flags & ts.SymbolFlags.Enum) {
    const members = []
    if (sym.exports) {
      sym.exports.forEach((_, key) => {
        members.push(String(key))
      })
    }
    members.sort(asciiCompare)
    return { kind: "enum", hasValue, members }
  }

  // 2. Class
  if (sym.flags & ts.SymbolFlags.Class) {
    const ctorType = checker.getTypeOfSymbolAtLocation(sym, anchorNode)
    const instanceType = checker.getDeclaredTypeOfSymbol(sym)
    const constructors = extractConstructSignaturesOfType(checker, ctorType, anchorNode)

    const methods = {}
    const properties = {}
    const instanceProps = checker.getPropertiesOfType(instanceType)
    const instEntries = []
    for (const prop of instanceProps) {
      if (isNonPublicMember(prop)) continue
      const name = formatPropertyName(prop)
      const optional = Boolean(prop.flags & ts.SymbolFlags.Optional)
      const propAnchor = prop.valueDeclaration ?? prop.declarations?.[0] ?? anchorNode
      const propType = checker.getTypeOfSymbolAtLocation(prop, propAnchor)
      const signatures = extractCallSignaturesOfType(checker, propType, propAnchor)
      const isMethodDecl = (prop.getDeclarations() ?? []).some(d => ts.isMethodDeclaration(d) || ts.isMethodSignature(d))
      instEntries.push({ name, optional, signatures, isMethod: isMethodDecl || signatures.length > 0 })
    }
    instEntries.sort((a, b) => asciiCompare(a.name, b.name))
    for (const item of instEntries) {
      if (item.isMethod && item.signatures.length > 0) {
        methods[item.name] = { optional: item.optional, signatures: item.signatures }
      } else {
        properties[item.name] = { optional: item.optional }
      }
    }

    const staticMethods = {}
    const staticProperties = {}
    const staticProps = checker.getPropertiesOfType(ctorType)
    const staticEntries = []
    for (const prop of staticProps) {
      const propName = prop.getName()
      if (propName === "prototype" || (prop.flags & ts.SymbolFlags.Prototype)) continue
      if (isNonPublicMember(prop)) continue
      if (isExternalOrDefaultLibraryOnlySymbol(program, prop)) continue
      const name = formatPropertyName(prop)
      const optional = Boolean(prop.flags & ts.SymbolFlags.Optional)
      const propAnchor = prop.valueDeclaration ?? prop.declarations?.[0] ?? anchorNode
      const propType = checker.getTypeOfSymbolAtLocation(prop, propAnchor)
      const signatures = extractCallSignaturesOfType(checker, propType, propAnchor)
      const isMethodDecl = (prop.getDeclarations() ?? []).some(d => ts.isMethodDeclaration(d) || ts.isMethodSignature(d))
      staticEntries.push({ name, optional, signatures, isMethod: isMethodDecl || signatures.length > 0 })
    }
    staticEntries.sort((a, b) => asciiCompare(a.name, b.name))
    for (const item of staticEntries) {
      if (item.isMethod && item.signatures.length > 0) {
        staticMethods[item.name] = { optional: item.optional, signatures: item.signatures }
      } else {
        staticProperties[item.name] = { optional: item.optional }
      }
    }

    const record = { kind: "class", hasValue, constructors, methods, properties }
    if (Object.keys(staticMethods).length > 0) record.staticMethods = staticMethods
    if (Object.keys(staticProperties).length > 0) record.staticProperties = staticProperties
    return record
  }

  // 3. Function declaration
  if (sym.flags & ts.SymbolFlags.Function) {
    const fnType = checker.getTypeOfSymbolAtLocation(sym, anchorNode)
    const signatures = extractCallSignaturesOfType(checker, fnType, anchorNode)
    return { kind: "function", hasValue, signatures }
  }

  // 4. Namespace / Module value
  if (
    (sym.flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule))
    && !(sym.flags & (ts.SymbolFlags.Variable | ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias))
  ) {
    const members = {}
    const nsExports = checker.getExportsOfModule(sym)
    const nsRuntime = new Set()
    if (hasValue) {
      for (const child of nsExports) {
        const target = (child.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(child) : child
        if (target.flags & ts.SymbolFlags.Value) nsRuntime.add(child.getName())
      }
    }
    for (const child of [...nsExports].sort((a, b) => asciiCompare(a.getName(), b.getName()))) {
      members[child.getName()] = extractTsSymbol(program, checker, child, sourceFile, nsRuntime)
    }
    return { kind: "namespace", hasValue, members }
  }

  // 5. Variable / Constant (including callable const functions and const adapter objects)
  if (sym.flags & ts.SymbolFlags.Variable) {
    const varType = checker.getTypeOfSymbolAtLocation(sym, anchorNode)
    const decl = sym.valueDeclaration
    const unwrappedInit = decl && ts.isVariableDeclaration(decl) && decl.initializer
      ? unwrapExpression(decl.initializer)
      : null

    if (unwrappedInit && ts.isObjectLiteralExpression(unwrappedInit)) {
      const properties = extractConstObjectLiteralProperties(checker, unwrappedInit, varType, anchorNode)
      return { kind: "variable", hasValue, properties }
    }

    // Callable const export (e.g. `export const fn = (x: string) => ...`)
    const callSigs = extractCallSignaturesOfType(checker, varType, anchorNode)
    if (callSigs.length > 0) {
      const ownProps = extractObjectProperties(checker, varType, anchorNode, { excludeDefaultLibrary: true, program })
      if (Object.keys(ownProps).length === 0) {
        return { kind: "function", hasValue, signatures: callSigs }
      }
      return { kind: "variable", hasValue, signatures: callSigs, properties: ownProps }
    }

    // Literal tuple constant (e.g. `export const executionModes = ["oneshot", "session", "auto"] as const`)
    if (checker.isTupleType(varType)) {
      const typeArgs = checker.getTypeArguments(/** @type {ts.TypeReference} */ (varType))
      if (typeArgs.length > 0 && typeArgs.every(isLiteralConstituent)) {
        const members = [...new Set(typeArgs.map(t => formatType(checker, t)))].sort(asciiCompare)
        return { kind: "variable", hasValue, members }
      }
    }

    if (isPlainObjectType(checker, varType)) {
      const properties = extractObjectProperties(checker, varType, anchorNode, { excludeDefaultLibrary: true, program })
      if (Object.keys(properties).length > 0) {
        return { kind: "variable", hasValue, properties }
      }
    }

    return {
      kind: "variable",
      hasValue,
      type: formatType(checker, varType),
    }
  }

  // 6. Interface
  if (sym.flags & ts.SymbolFlags.Interface) {
    const ifaceType = checker.getDeclaredTypeOfSymbol(sym)
    const properties = extractObjectProperties(checker, ifaceType, anchorNode)
    const callSigs = extractCallSignaturesOfType(checker, ifaceType, anchorNode)
    const record = { kind: "interface", hasValue: false, properties }
    if (callSigs.length > 0) record.signatures = callSigs
    return record
  }

  // 7. Type Alias
  if (sym.flags & ts.SymbolFlags.TypeAlias) {
    const aliasType = checker.getDeclaredTypeOfSymbol(sym)

    const literalMembers = extractLiteralMembers(checker, aliasType)
    if (literalMembers) {
      return { kind: "type", hasValue: false, members: literalMembers }
    }

    const discUnion = extractDiscriminatedUnion(checker, aliasType, anchorNode)
    if (discUnion) {
      return {
        kind: "type",
        hasValue: false,
        discriminant: discUnion.discriminant,
        members: discUnion.members,
        variants: discUnion.variants,
      }
    }

    const callSigs = extractCallSignaturesOfType(checker, aliasType, anchorNode)
    if (callSigs.length > 0 && !aliasType.isUnion()) {
      const ownProps = extractObjectProperties(checker, aliasType, anchorNode, { excludeDefaultLibrary: true, program })
      const record = { kind: "type", hasValue: false, signatures: callSigs }
      if (Object.keys(ownProps).length > 0) record.properties = ownProps
      return record
    }

    if (aliasType.isUnion()) {
      const unionMembers = extractUnionMembers(checker, aliasType)
      if (unionMembers && unionMembers.length > 0) {
        return { kind: "type", hasValue: false, unionMembers }
      }
    }

    if (!aliasType.isUnion() && isPlainObjectType(checker, aliasType)) {
      const properties = extractObjectProperties(checker, aliasType, anchorNode)
      if (Object.keys(properties).length > 0) {
        return { kind: "type", hasValue: false, properties }
      }
    }

    return {
      kind: "type",
      hasValue: false,
      type: formatType(checker, aliasType),
    }
  }

  return { kind: "variable", hasValue }
}

/**
 * Extract the public TypeScript API surface across all ESM subpaths declared in package.json exports.
 * @param {string} repoRoot
 */
export function extractTsApiSurface(repoRoot = DEFAULT_REPO_ROOT) {
  const root = resolve(repoRoot)
  const buildConfig = loadTsBuildConfig(root)
  const subpaths = resolveExportSubpaths(root, buildConfig)
  if (subpaths.length === 0) return {}

  const program = ts.createProgram({
    rootNames: buildConfig.fileNames,
    options: buildConfig.options,
  })
  const checker = program.getTypeChecker()
  const surface = {}

  for (const { subpath, sourcePath } of subpaths) {
    const sourceFile = program.getSourceFile(sourcePath)
    if (!sourceFile) {
      throw new Error(`TypeScript program did not load source file for export subpath "${subpath}": ${sourcePath}`)
    }
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile)
    const runtimeExportNames = collectRuntimeExportNames(checker, sourceFile)
    const exportsMap = {}
    if (moduleSymbol) {
      const exported = [...checker.getExportsOfModule(moduleSymbol)].sort((a, b) =>
        asciiCompare(a.getName(), b.getName()),
      )
      for (const rawSym of exported) {
        exportsMap[rawSym.getName()] = extractTsSymbol(program, checker, rawSym, sourceFile, runtimeExportNames)
      }
    }
    surface[subpath] = exportsMap
  }

  return canonicalize(surface)
}

const PYTHON_AST_EXTRACTOR = String.raw`
import ast
import json
import sys
from pathlib import Path


def parse_all_strings(expr, module_name):
    if isinstance(expr, (ast.List, ast.Tuple)):
        items = []
        for elt in expr.elts:
            if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                items.append(elt.value)
            else:
                raise RuntimeError(f"{module_name}: __all__ must contain only string literals")
        return items
    raise RuntimeError(f"{module_name}: __all__ must be a literal list or tuple of strings")


def extract_literal_members(expr):
    if not isinstance(expr, ast.Subscript):
        return None
    base = expr.value
    is_literal = (
        (isinstance(base, ast.Name) and base.id == "Literal")
        or (isinstance(base, ast.Attribute) and base.attr == "Literal")
    )
    if not is_literal:
        return None
    slc = expr.slice
    elts = slc.elts if isinstance(slc, ast.Tuple) else [slc]
    members = []
    for elt in elts:
        if isinstance(elt, ast.Constant) and isinstance(elt.value, (str, int, float, bool, type(None))):
            members.append(json.dumps(elt.value))
        else:
            return None
    return sorted(set(members))


def extract_union_members(expr):
    parts = []

    def flatten(node):
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            if not flatten(node.left):
                parts.append(ast.unparse(node.left))
            if not flatten(node.right):
                parts.append(ast.unparse(node.right))
            return True
        if isinstance(node, ast.Subscript):
            lit = extract_literal_members(node)
            if lit is not None:
                parts.extend(lit)
                return True
            base = node.value
            base_name = base.id if isinstance(base, ast.Name) else (base.attr if isinstance(base, ast.Attribute) else None)
            if base_name == "Union":
                slc = node.slice
                elts = slc.elts if isinstance(slc, ast.Tuple) else [slc]
                for elt in elts:
                    if not flatten(elt):
                        parts.append(ast.unparse(elt))
                return True
            if base_name == "Optional":
                if not flatten(node.slice):
                    parts.append(ast.unparse(node.slice))
                parts.append("None")
                return True
        return False

    if flatten(expr) and parts:
        return sorted(set(parts))
    return None


def decorator_names(decorators):
    names = set()
    for dec in decorators:
        if isinstance(dec, ast.Name):
            names.add(dec.id)
        elif isinstance(dec, ast.Attribute):
            names.add(dec.attr)
        elif isinstance(dec, ast.Call):
            if isinstance(dec.func, ast.Name):
                names.add(dec.func.id)
            elif isinstance(dec.func, ast.Attribute):
                names.add(dec.func.attr)
    return names


def is_property_accessor(decorators):
    for dec in decorators:
        if isinstance(dec, ast.Name) and dec.id == "property":
            return "getter"
        if isinstance(dec, ast.Attribute) and dec.attr in ("setter", "deleter"):
            return dec.attr
    return None


def extract_function_sig(node, is_method=False):
    decs = decorator_names(node.decorator_list) if is_method else set()
    is_static = "staticmethod" in decs
    posonly = list(node.args.posonlyargs)
    regular = list(node.args.args)
    defaults = list(node.args.defaults)
    pos_all = posonly + regular

    if is_method and not is_static and pos_all:
        if posonly:
            posonly = posonly[1:]
        else:
            regular = regular[1:]
        pos_all = posonly + regular

    total_pos = len(pos_all)
    num_defaults = min(len(defaults), total_pos)
    first_default_idx = total_pos - num_defaults
    min_pos = first_default_idx
    has_varargs = node.args.vararg is not None
    max_pos = None if has_varargs else total_pos

    params = []
    for idx, arg in enumerate(posonly):
        params.append({"name": arg.arg, "kind": "posonly", "hasDefault": idx >= first_default_idx})
    for j, arg in enumerate(regular):
        idx = len(posonly) + j
        params.append({"name": arg.arg, "kind": "pos_or_kw", "hasDefault": idx >= first_default_idx})

    required_kwonly = []
    for arg, default in zip(node.args.kwonlyargs, node.args.kw_defaults):
        has_def = default is not None
        params.append({"name": arg.arg, "kind": "kwonly", "hasDefault": has_def})
        if not has_def:
            required_kwonly.append(arg.arg)
    required_kwonly.sort()

    accepted = sorted(set([a.arg for a in regular] + [a.arg for a in node.args.kwonlyargs]))
    return {
        "isAsync": isinstance(node, ast.AsyncFunctionDef),
        "params": params,
        "minPosArgs": min_pos,
        "maxPosArgs": max_pos,
        "requiredKwOnlyArgs": required_kwonly,
        "acceptedArgs": accepted,
        "hasVarArgs": has_varargs,
        "hasKwargs": node.args.kwarg is not None,
    }


def is_typed_dict_class(node, local_classes, seen=None):
    seen = seen or set()
    if node.name in seen:
        return False
    seen.add(node.name)
    for base in node.bases:
        if isinstance(base, ast.Name):
            if base.id == "TypedDict":
                return True
            if base.id in local_classes and is_typed_dict_class(local_classes[base.id], local_classes, seen):
                return True
        elif isinstance(base, ast.Attribute) and base.attr == "TypedDict":
            return True
    return False


def is_dataclass_class(node, local_classes, seen=None):
    seen = seen or set()
    if node.name in seen:
        return False
    seen.add(node.name)
    if "dataclass" in decorator_names(node.decorator_list):
        return True
    for base in node.bases:
        if isinstance(base, ast.Name) and base.id in local_classes:
            if is_dataclass_class(local_classes[base.id], local_classes, seen):
                return True
    return False


def is_typed_dict_total_false(node):
    for kw in node.keywords:
        if kw.arg == "total" and isinstance(kw.value, ast.Constant) and kw.value.value is False:
            return True
    return False


def typed_dict_field_optional(annotation, default_optional):
    cur = annotation
    while isinstance(cur, ast.Subscript):
        base = cur.value
        name = base.id if isinstance(base, ast.Name) else (base.attr if isinstance(base, ast.Attribute) else None)
        if name == "Annotated":
            slc = cur.slice
            cur = slc.elts[0] if isinstance(slc, ast.Tuple) and slc.elts else slc
            continue
        if name == "Required":
            return False
        if name == "NotRequired":
            return True
        break
    return default_optional


def is_dataclass_field_optional(value_expr):
    if value_expr is None:
        return False
    if isinstance(value_expr, ast.Call):
        func = value_expr.func
        func_name = func.id if isinstance(func, ast.Name) else (func.attr if isinstance(func, ast.Attribute) else None)
        if func_name == "field":
            kw_map = {kw.arg: kw.value for kw in value_expr.keywords if kw.arg is not None}
            if "init" in kw_map and isinstance(kw_map["init"], ast.Constant) and kw_map["init"].value is False:
                return True
            return "default" in kw_map or "default_factory" in kw_map
    return True


def is_classvar_annotation(annotation):
    cur = annotation
    if isinstance(cur, ast.Subscript):
        base = cur.value
        name = base.id if isinstance(base, ast.Name) else (base.attr if isinstance(base, ast.Attribute) else None)
        return name == "ClassVar"
    return isinstance(cur, ast.Name) and cur.id == "ClassVar"


def apply_partial_to_sig(target_record, call_node):
    if target_record.get("kind") not in ("function", "async_function"):
        return None
    if any(isinstance(arg, ast.Starred) for arg in call_node.args[1:]):
        return None
    if any(kw.arg is None for kw in call_node.keywords):
        return None

    bound_pos_count = len(call_node.args) - 1
    bound_kw_names = {kw.arg for kw in call_node.keywords if kw.arg is not None}

    orig_params = [dict(p) for p in target_record.get("params", [])]
    pos_params = [p for p in orig_params if p["kind"] in ("posonly", "pos_or_kw")]
    kw_params = [p for p in orig_params if p["kind"] == "kwonly"]

    remaining_pos = pos_params[bound_pos_count:]
    new_params = []
    switched_to_kwonly = False
    for p in remaining_pos:
        if p["name"] in bound_kw_names and p["kind"] == "pos_or_kw":
            switched_to_kwonly = True
            new_params.append({"name": p["name"], "kind": "kwonly", "hasDefault": True})
        elif switched_to_kwonly:
            new_params.append({"name": p["name"], "kind": "kwonly", "hasDefault": p["hasDefault"]})
        else:
            new_params.append(p)

    for p in kw_params:
        has_def = p["hasDefault"] or (p["name"] in bound_kw_names)
        new_params.append({"name": p["name"], "kind": "kwonly", "hasDefault": has_def})

    final_pos = [p for p in new_params if p["kind"] in ("posonly", "pos_or_kw")]
    min_pos = sum(1 for p in final_pos if not p["hasDefault"])
    has_varargs = bool(target_record.get("hasVarArgs", False)) and not switched_to_kwonly
    max_pos = None if has_varargs else len(final_pos)
    req_kw = sorted(p["name"] for p in new_params if p["kind"] == "kwonly" and not p["hasDefault"])
    accepted = sorted({p["name"] for p in new_params if p["kind"] in ("pos_or_kw", "kwonly")})

    return {
        "kind": target_record["kind"],
        "isAsync": bool(target_record.get("isAsync", False)),
        "params": new_params,
        "minPosArgs": min_pos,
        "maxPosArgs": max_pos,
        "requiredKwOnlyArgs": req_kw,
        "acceptedArgs": accepted,
        "hasVarArgs": has_varargs,
        "hasKwargs": bool(target_record.get("hasKwargs", False)),
    }


def collect_class_members(node, local_classes, seen=None):
    seen = seen or set()
    if node.name in seen:
        return {}, set(), None
    seen.add(node.name)
    fields = {}
    properties = set()
    init_node = None

    for base in node.bases:
        if isinstance(base, ast.Name) and base.id in local_classes:
            b_fields, b_props, b_init = collect_class_members(local_classes[base.id], local_classes, seen)
            fields.update(b_fields)
            properties.update(b_props)
            if b_init is not None:
                init_node = b_init

    typed_dict = is_typed_dict_class(node, local_classes)
    dataclass_flag = is_dataclass_class(node, local_classes)
    total_false = is_typed_dict_total_false(node)
    for stmt in node.body:
        if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
            name = stmt.target.id
            if name.startswith("_"):
                continue
            if dataclass_flag and is_classvar_annotation(stmt.annotation):
                continue
            if typed_dict:
                optional = typed_dict_field_optional(stmt.annotation, total_false)
            elif dataclass_flag:
                optional = is_dataclass_field_optional(stmt.value)
            else:
                optional = stmt.value is not None
            fields[name] = {"optional": optional}
        elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if stmt.name == "__init__":
                init_node = stmt
                continue
            if stmt.name.startswith("_"):
                continue
            if is_property_accessor(stmt.decorator_list) == "getter":
                properties.add(stmt.name)

    return fields, properties, init_node


def extract_class_record(node, local_classes):
    methods = {}
    for stmt in node.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if stmt.name.startswith("_"):
                continue
            if is_property_accessor(stmt.decorator_list) is not None:
                continue
            methods[stmt.name] = extract_function_sig(stmt, is_method=True)

    fields, properties, init_node = collect_class_members(node, local_classes)
    typed_dict = is_typed_dict_class(node, local_classes)
    dataclass_flag = is_dataclass_class(node, local_classes)

    record = {
        "kind": "class",
        "methods": {k: methods[k] for k in sorted(methods)},
    }
    if typed_dict:
        record["isTypedDict"] = True
    if dataclass_flag:
        record["isDataclass"] = True
    if init_node is not None:
        record["constructor"] = extract_function_sig(init_node, is_method=True)
    if fields:
        record["fields"] = {k: fields[k] for k in sorted(fields)}
    if properties:
        record["properties"] = sorted(properties)
    return record


def parse_module_index(path, module_name):
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    all_names = None
    defs = {}
    local_classes = {}
    rel_imports = {}
    ext_imports = set()
    type_alias_cls = getattr(ast, "TypeAlias", None)

    for node in tree.body:
        if isinstance(node, ast.FunctionDef):
            defs[node.name] = ("function", node)
        elif isinstance(node, ast.AsyncFunctionDef):
            defs[node.name] = ("async_function", node)
        elif isinstance(node, ast.ClassDef):
            defs[node.name] = ("class", node)
            local_classes[node.name] = node
        elif type_alias_cls is not None and isinstance(node, type_alias_cls):
            defs[node.name.id] = ("variable", node.value)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    if target.id == "__all__":
                        all_names = parse_all_strings(node.value, module_name)
                    else:
                        defs[target.id] = ("variable", node.value)
                elif isinstance(target, ast.Subscript) and isinstance(target.value, ast.Name) and target.value.id == "__all__":
                    raise RuntimeError(f"{module_name}: unsupported dynamic subscript assignment to __all__")
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            if node.target.id == "__all__":
                if node.value is None:
                    raise RuntimeError(f"{module_name}: __all__ annotation without literal value is unsupported")
                all_names = parse_all_strings(node.value, module_name)
            else:
                defs[node.target.id] = ("variable", node.value)
        elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name) and node.target.id == "__all__":
            if not isinstance(node.op, ast.Add):
                raise RuntimeError(f"{module_name}: unsupported augmented assignment on __all__")
            added = parse_all_strings(node.value, module_name)
            all_names = (all_names or []) + added
        elif isinstance(node, ast.Delete):
            for target in node.targets:
                if (isinstance(target, ast.Name) and target.id == "__all__") or (
                    isinstance(target, ast.Subscript) and isinstance(target.value, ast.Name) and target.value.id == "__all__"
                ):
                    raise RuntimeError(f"{module_name}: unsupported dynamic deletion on __all__")
        elif (
            isinstance(node, ast.Expr)
            and isinstance(node.value, ast.Call)
            and isinstance(node.value.func, ast.Attribute)
            and isinstance(node.value.func.value, ast.Name)
            and node.value.func.value.id == "__all__"
        ):
            call = node.value
            method = call.func.attr
            if call.keywords:
                raise RuntimeError(f"{module_name}: unsupported keyword arguments in __all__.{method}()")
            if method == "append":
                if len(call.args) == 1 and isinstance(call.args[0], ast.Constant) and isinstance(call.args[0].value, str):
                    all_names = (all_names or []) + [call.args[0].value]
                else:
                    raise RuntimeError(f"{module_name}: __all__.append() requires a single string literal")
            elif method == "extend":
                if len(call.args) == 1:
                    all_names = (all_names or []) + parse_all_strings(call.args[0], module_name)
                else:
                    raise RuntimeError(f"{module_name}: __all__.extend() requires a single literal list/tuple")
            elif method == "remove":
                if len(call.args) == 1 and isinstance(call.args[0], ast.Constant) and isinstance(call.args[0].value, str):
                    target_val = call.args[0].value
                    if all_names is None or target_val not in all_names:
                        raise RuntimeError(f"{module_name}: __all__.remove({target_val!r}) target not present in __all__")
                    all_names = list(all_names)
                    all_names.remove(target_val)
                else:
                    raise RuntimeError(f"{module_name}: __all__.remove() requires a single string literal")
            else:
                raise RuntimeError(f"{module_name}: unsupported dynamic mutation __all__.{method}()")
        elif isinstance(node, ast.ImportFrom):
            if node.level and node.level > 0:
                for alias in node.names:
                    if alias.name == "*":
                        continue
                    local_name = alias.asname or alias.name
                    rel_imports[local_name] = (node.level, node.module, alias.name)
            else:
                for alias in node.names:
                    if alias.name == "*":
                        continue
                    ext_imports.add(alias.asname or alias.name)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                ext_imports.add(alias.asname or alias.name.split(".")[0])

    return {
        "path": path,
        "module_name": module_name,
        "is_pkg": path.name == "__init__.py",
        "all_names": all_names,
        "defs": defs,
        "local_classes": local_classes,
        "rel_imports": rel_imports,
        "ext_imports": ext_imports,
    }


def resolve_relative_module(pkg_root, current_mod_name, is_pkg, level, target_mod):
    parts = current_mod_name.split(".")
    up = level - 1 if is_pkg else level
    if up > len(parts):
        return None, None
    base_parts = parts[: len(parts) - up] if up > 0 else list(parts)
    if target_mod:
        base_parts.extend(target_mod.split("."))
    if not base_parts or base_parts[0] != "exogent":
        return None, None

    rel_parts = base_parts[1:]
    if not rel_parts:
        candidate = pkg_root / "__init__.py"
        return ("exogent", candidate) if candidate.is_file() else (None, None)

    file_candidate = pkg_root.joinpath(*rel_parts).with_suffix(".py")
    if file_candidate.is_file():
        return ".".join(base_parts), file_candidate

    pkg_candidate = pkg_root.joinpath(*rel_parts, "__init__.py")
    if pkg_candidate.is_file():
        return ".".join(base_parts), pkg_candidate

    return None, None


def main():
    repo_root = Path(sys.argv[1]).resolve()
    pkg_root = repo_root / "python" / "src" / "exogent"
    if not pkg_root.is_dir():
        print("{}")
        return

    module_cache = {}

    def load_module(mod_name, path):
        if mod_name not in module_cache:
            module_cache[mod_name] = parse_module_index(path, mod_name)
        return module_cache[mod_name]

    def resolve_symbol(mod_name, path, sym_name, visited=None):
        visited = set() if visited is None else set(visited)
        key = (mod_name, sym_name)
        if key in visited:
            return {"kind": "variable"}
        visited.add(key)

        idx = load_module(mod_name, path)
        if sym_name in idx["defs"]:
            kind, node = idx["defs"][sym_name]
            if kind in ("function", "async_function"):
                sig = extract_function_sig(node, is_method=False)
                return {"kind": kind, **sig}
            if kind == "class":
                return extract_class_record(node, idx["local_classes"])
            if node is not None:
                if isinstance(node, ast.Lambda):
                    sig = extract_function_sig(node, is_method=False)
                    return {"kind": "function", **sig}
                if isinstance(node, ast.Name) and (node.id in idx["defs"] or node.id in idx["rel_imports"]):
                    return resolve_symbol(mod_name, path, node.id, visited)
                if isinstance(node, ast.Call) and node.args:
                    func = node.func
                    func_name = func.id if isinstance(func, ast.Name) else (func.attr if isinstance(func, ast.Attribute) else None)
                    if func_name == "partial" and isinstance(node.args[0], ast.Name):
                        target_name = node.args[0].id
                        if target_name in idx["defs"] or target_name in idx["rel_imports"]:
                            target_rec = resolve_symbol(mod_name, path, target_name, visited)
                            partial_rec = apply_partial_to_sig(target_rec, node)
                            if partial_rec is not None:
                                return partial_rec
            record = {"kind": "variable"}
            if node is not None:
                lit_members = extract_literal_members(node)
                if lit_members:
                    record["members"] = lit_members
                else:
                    union_members = extract_union_members(node)
                    if union_members:
                        record["unionMembers"] = union_members
            return record

        if sym_name in idx["rel_imports"]:
            level, target_mod, imported_name = idx["rel_imports"][sym_name]
            target_mod_name, target_path = resolve_relative_module(
                pkg_root, mod_name, idx["is_pkg"], level, target_mod
            )
            if target_mod_name and target_path:
                if target_mod is None:
                    sub_mod_name, sub_path = resolve_relative_module(
                        pkg_root, mod_name, idx["is_pkg"], level, imported_name
                    )
                    if sub_mod_name and sub_path and imported_name not in load_module(target_mod_name, target_path)["defs"]:
                        return {"kind": "variable"}
                return resolve_symbol(target_mod_name, target_path, imported_name, visited)
            raise RuntimeError(f"{mod_name}: unable to resolve relative import for '{sym_name}'")

        if sym_name in idx["ext_imports"]:
            return {"kind": "variable"}

        raise RuntimeError(f"{mod_name}: exported symbol '{sym_name}' in __all__ is not defined or imported")

    public_modules = []
    init_file = pkg_root / "__init__.py"
    if init_file.is_file():
        public_modules.append(("exogent", init_file))

    for path in sorted(pkg_root.rglob("*.py")):
        rel = path.relative_to(pkg_root)
        parts = rel.parts
        if parts == ("__init__.py",):
            continue
        if any(part.startswith("_") for part in parts[:-1]):
            continue
        if parts[-1] == "__init__.py":
            mod_name = ".".join(["exogent", *parts[:-1]])
            public_modules.append((mod_name, path))
        elif not parts[-1].startswith("_"):
            mod_name = ".".join(["exogent", *parts[:-1], path.stem])
            public_modules.append((mod_name, path))

    public_modules.sort(key=lambda pair: pair[0])

    surface = {}
    for mod_name, path in public_modules:
        idx = load_module(mod_name, path)
        if idx["all_names"] is not None:
            names = sorted(set(idx["all_names"]))
        else:
            names = sorted(name for name in idx["defs"].keys() if not name.startswith("_"))
        mod_surface = {}
        for name in names:
            mod_surface[name] = resolve_symbol(mod_name, path, name)
        surface[mod_name] = mod_surface

    print(json.dumps(surface, sort_keys=True))


if __name__ == "__main__":
    main()
`

/**
 * Extract the public Python API surface under python/src/exogent/ using Python 3 stdlib ast.
 * @param {string} repoRoot
 */
export function extractPythonApiSurface(repoRoot = DEFAULT_REPO_ROOT) {
  const root = resolve(repoRoot)
  let raw
  try {
    raw = execFileSync("python3", ["-c", PYTHON_AST_EXTRACTOR, root], {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    })
  } catch (error) {
    const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : ""
    const detail = stderr || (error instanceof Error ? error.message : String(error))
    throw new Error(`Python API surface extraction failed: ${detail}`)
  }
  return canonicalize(JSON.parse(raw))
}

/**
 * Extract both TypeScript and Python public API surfaces.
 * @param {string} repoRoot
 */
export function extractApiSurface(repoRoot = DEFAULT_REPO_ROOT) {
  const root = resolve(repoRoot)
  return canonicalize({
    schemaVersion: SCHEMA_VERSION,
    typescript: extractTsApiSurface(root),
    python: extractPythonApiSurface(root),
  })
}

/**
 * Strictly validate an ApiSurface payload (fail closed on `{}` or malformed baselines).
 * @returns {string[]} list of schema validation errors (empty when valid)
 */
export function validateApiSurface(surface, label = "baseline") {
  const errors = []
  if (!isPlainObject(surface)) {
    return [`${label}: expected a JSON object`]
  }
  if (surface.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`${label}: expected schemaVersion === ${SCHEMA_VERSION}, got ${JSON.stringify(surface.schemaVersion)}`)
  }
  if (!isPlainObject(surface.typescript)) {
    errors.push(`${label}: missing or invalid "typescript" object section`)
  }
  if (!isPlainObject(surface.python)) {
    errors.push(`${label}: missing or invalid "python" object section`)
  }
  if (errors.length > 0) return errors

  function validateTsSig(path, sig, requireReturn) {
    if (!isPlainObject(sig)) {
      errors.push(`${path}: expected signature object`)
      return
    }
    if (!Number.isInteger(sig.minArgs) || sig.minArgs < 0) {
      errors.push(`${path}.minArgs: expected non-negative integer`)
    }
    if (sig.maxArgs !== null && (!Number.isInteger(sig.maxArgs) || sig.maxArgs < 0)) {
      errors.push(`${path}.maxArgs: expected non-negative integer or null`)
    }
    if (requireReturn) {
      const mode = sig.asyncMode ?? (sig.isAsync ? "async" : "sync")
      if (!VALID_ASYNC_MODES.has(mode)) {
        errors.push(`${path}.asyncMode: invalid value ${JSON.stringify(sig.asyncMode)}`)
      }
      if (sig.returnType !== undefined && typeof sig.returnType !== "string") {
        errors.push(`${path}.returnType: expected string`)
      }
    }
    if (sig.params !== undefined) {
      if (!Array.isArray(sig.params)) {
        errors.push(`${path}.params: expected array`)
      } else {
        for (let i = 0; i < sig.params.length; i++) {
          const p = sig.params[i]
          if (!isPlainObject(p) || typeof p.optional !== "boolean" || typeof p.rest !== "boolean" || typeof p.type !== "string") {
            errors.push(`${path}.params[${i}]: expected { optional: boolean, rest: boolean, type: string }`)
          }
        }
      }
    }
  }

  function validateTsPropMap(path, props) {
    if (!isPlainObject(props)) {
      errors.push(`${path}: expected properties object`)
      return
    }
    for (const [propName, desc] of Object.entries(props)) {
      if (!isPlainObject(desc) || typeof desc.optional !== "boolean") {
        errors.push(`${path}.${propName}: expected property descriptor with boolean optional`)
        continue
      }
      if (desc.signatures !== undefined) {
        if (!Array.isArray(desc.signatures)) {
          errors.push(`${path}.${propName}.signatures: expected array`)
        } else {
          desc.signatures.forEach((s, idx) => validateTsSig(`${path}.${propName}.signatures[${idx}]`, s, true))
        }
      }
    }
  }

  function validateTsSymbol(path, rec) {
    if (!isPlainObject(rec)) {
      errors.push(`${path}: expected symbol object`)
      return
    }
    if (!VALID_TS_KINDS.has(rec.kind)) {
      errors.push(`${path}.kind: invalid TS symbol kind ${JSON.stringify(rec.kind)}`)
      return
    }
    if (typeof rec.hasValue !== "boolean") {
      errors.push(`${path}.hasValue: expected boolean`)
    }
    if (rec.kind === "function" && !Array.isArray(rec.signatures)) {
      errors.push(`${path}.signatures: expected array for function symbol`)
    }
    if (rec.kind === "enum" && !Array.isArray(rec.members)) {
      errors.push(`${path}.members: expected string[] for enum symbol`)
    }
    if (rec.kind === "class") {
      if (!Array.isArray(rec.constructors)) errors.push(`${path}.constructors: expected array for class symbol`)
      if (!isPlainObject(rec.methods)) errors.push(`${path}.methods: expected object for class symbol`)
      if (!isPlainObject(rec.properties)) errors.push(`${path}.properties: expected object for class symbol`)
    }
    if (rec.kind === "interface" && !isPlainObject(rec.properties)) {
      errors.push(`${path}.properties: expected object for interface symbol`)
    }
    if (rec.kind === "namespace" && !isPlainObject(rec.members)) {
      errors.push(`${path}.members: expected object for namespace symbol`)
    }
    if (rec.signatures !== undefined) {
      if (!Array.isArray(rec.signatures)) errors.push(`${path}.signatures: expected array`)
      else rec.signatures.forEach((s, idx) => validateTsSig(`${path}.signatures[${idx}]`, s, true))
    }
    if (rec.constructors !== undefined) {
      if (!Array.isArray(rec.constructors)) errors.push(`${path}.constructors: expected array`)
      else rec.constructors.forEach((s, idx) => validateTsSig(`${path}.constructors[${idx}]`, s, false))
    }
    if (rec.properties !== undefined) validateTsPropMap(`${path}.properties`, rec.properties)
    if (rec.methods !== undefined) validateTsPropMap(`${path}.methods`, rec.methods)
    if (rec.staticProperties !== undefined) validateTsPropMap(`${path}.staticProperties`, rec.staticProperties)
    if (rec.staticMethods !== undefined) validateTsPropMap(`${path}.staticMethods`, rec.staticMethods)
    if (rec.kind === "namespace" && rec.members !== undefined) {
      if (!isPlainObject(rec.members)) errors.push(`${path}.members: expected namespace member object`)
      else {
        for (const [k, v] of Object.entries(rec.members)) validateTsSymbol(`${path}.${k}`, v)
      }
    } else if (rec.members !== undefined && (!Array.isArray(rec.members) || !rec.members.every(m => typeof m === "string"))) {
      errors.push(`${path}.members: expected string[]`)
    }
    if (rec.unionMembers !== undefined && (!Array.isArray(rec.unionMembers) || !rec.unionMembers.every(m => typeof m === "string"))) {
      errors.push(`${path}.unionMembers: expected string[]`)
    }
    if (rec.variants !== undefined) {
      if (!isPlainObject(rec.variants)) errors.push(`${path}.variants: expected object`)
      else {
        for (const [tag, v] of Object.entries(rec.variants)) {
          if (!isPlainObject(v) || !isPlainObject(v.properties)) {
            errors.push(`${path}.variants[${tag}]: expected { properties }`)
          } else {
            validateTsPropMap(`${path}.variants[${tag}].properties`, v.properties)
          }
        }
      }
    }
  }

  for (const [subpath, exportsMap] of Object.entries(surface.typescript)) {
    if (!isPlainObject(exportsMap)) {
      errors.push(`${label}.typescript["${subpath}"]: expected export map object`)
      continue
    }
    for (const [symName, rec] of Object.entries(exportsMap)) {
      validateTsSymbol(`${label}.typescript["${subpath}"].${symName}`, rec)
    }
  }

  function validatePySig(path, sig) {
    if (!isPlainObject(sig)) {
      errors.push(`${path}: expected Python signature object`)
      return
    }
    if (typeof sig.isAsync !== "boolean") errors.push(`${path}.isAsync: expected boolean`)
    if (!Number.isInteger(sig.minPosArgs) || sig.minPosArgs < 0) errors.push(`${path}.minPosArgs: expected non-negative integer`)
    if (sig.maxPosArgs !== null && (!Number.isInteger(sig.maxPosArgs) || sig.maxPosArgs < 0)) {
      errors.push(`${path}.maxPosArgs: expected non-negative integer or null`)
    }
    if (!Array.isArray(sig.requiredKwOnlyArgs) || !sig.requiredKwOnlyArgs.every(s => typeof s === "string")) {
      errors.push(`${path}.requiredKwOnlyArgs: expected string[]`)
    }
    if (!Array.isArray(sig.acceptedArgs) || !sig.acceptedArgs.every(s => typeof s === "string")) {
      errors.push(`${path}.acceptedArgs: expected string[]`)
    }
    if (typeof sig.hasKwargs !== "boolean") errors.push(`${path}.hasKwargs: expected boolean`)
    if (sig.params !== undefined) {
      if (!Array.isArray(sig.params)) {
        errors.push(`${path}.params: expected array`)
      } else {
        for (let i = 0; i < sig.params.length; i++) {
          const p = sig.params[i]
          if (
            !isPlainObject(p)
            || typeof p.name !== "string"
            || !VALID_PY_PARAM_KINDS.has(p.kind)
            || typeof p.hasDefault !== "boolean"
          ) {
            errors.push(`${path}.params[${i}]: expected { name, kind, hasDefault }`)
          }
        }
      }
    }
  }

  for (const [modName, exportsMap] of Object.entries(surface.python)) {
    if (!isPlainObject(exportsMap)) {
      errors.push(`${label}.python["${modName}"]: expected module export map object`)
      continue
    }
    for (const [symName, rec] of Object.entries(exportsMap)) {
      const path = `${label}.python["${modName}"].${symName}`
      if (!isPlainObject(rec)) {
        errors.push(`${path}: expected symbol object`)
        continue
      }
      if (!VALID_PY_KINDS.has(rec.kind)) {
        errors.push(`${path}.kind: invalid Python symbol kind ${JSON.stringify(rec.kind)}`)
        continue
      }
      if (rec.kind === "function" || rec.kind === "async_function") {
        validatePySig(path, rec)
      } else if (rec.kind === "class") {
        if (!isPlainObject(rec.methods)) {
          errors.push(`${path}.methods: expected object`)
        } else {
          for (const [mName, mSig] of Object.entries(rec.methods)) validatePySig(`${path}.methods.${mName}`, mSig)
        }
        if (Object.hasOwn(rec, "constructor")) validatePySig(`${path}.constructor`, rec.constructor)
        if (rec.fields !== undefined) {
          if (!isPlainObject(rec.fields)) {
            errors.push(`${path}.fields: expected object`)
          } else {
            for (const [fName, fDesc] of Object.entries(rec.fields)) {
              if (!isPlainObject(fDesc) || typeof fDesc.optional !== "boolean") {
                errors.push(`${path}.fields.${fName}: expected { optional: boolean }`)
              }
            }
          }
        }
        if (rec.properties !== undefined && (!Array.isArray(rec.properties) || !rec.properties.every(p => typeof p === "string"))) {
          errors.push(`${path}.properties: expected string[]`)
        }
      } else if (rec.kind === "variable") {
        if (rec.members !== undefined && (!Array.isArray(rec.members) || !rec.members.every(m => typeof m === "string"))) {
          errors.push(`${path}.members: expected string[]`)
        }
        if (rec.unionMembers !== undefined && (!Array.isArray(rec.unionMembers) || !rec.unionMembers.every(m => typeof m === "string"))) {
          errors.push(`${path}.unionMembers: expected string[]`)
        }
      }
    }
  }

  return errors
}

function stripOuterParens(typeStr) {
  let s = typeStr.trim()
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0
    let wrapsEntire = true
    let quote = null
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]
      if (quote) {
        if (ch === "\\" && i + 1 < s.length) {
          i++
          continue
        }
        if (ch === quote) quote = null
        continue
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch
        continue
      }
      if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++
      else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") {
        depth--
        if (depth === 0 && i < s.length - 1) {
          wrapsEntire = false
          break
        }
      }
    }
    if (!wrapsEntire) break
    s = s.slice(1, -1).trim()
  }
  return s
}

function splitTopLevelUnion(typeStr) {
  const s = stripOuterParens(typeStr)
  const parts = []
  let depth = 0
  let quote = null
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        i++
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch
      continue
    }
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth--
    else if (ch === "|" && depth === 0) {
      const part = stripOuterParens(s.slice(start, i))
      if (part) parts.push(part)
      start = i + 1
    }
  }
  const tail = stripOuterParens(s.slice(start))
  if (tail) parts.push(tail)
  return parts
}

function unwrapPromiseType(typeStr) {
  const s = stripOuterParens(typeStr)
  for (const prefix of ["Promise<", "PromiseLike<"]) {
    if (s.startsWith(prefix) && s.endsWith(">")) {
      return s.slice(prefix.length, -1).trim()
    }
  }
  return null
}

function unwrapArrayElementType(typeStr) {
  const s = stripOuterParens(typeStr)
  const withoutReadonly = s.startsWith("readonly ") ? s.slice("readonly ".length).trim() : s
  if (withoutReadonly.endsWith("[]")) {
    return stripOuterParens(withoutReadonly.slice(0, -2))
  }
  for (const prefix of ["ReadonlyArray<", "Array<"]) {
    if (s.startsWith(prefix) && s.endsWith(">")) {
      return s.slice(prefix.length, -1).trim()
    }
  }
  return s
}

/**
 * Contravariant parameter compatibility: `currType` must accept every value valid for `baseType`.
 */
function isTsParamTypeCompatible(baseType, currType) {
  const b = stripOuterParens(baseType)
  const c = stripOuterParens(currType)
  if (b === c) return true
  if (c === "any" || c === "unknown") return true
  if (b === "never") return true
  if (c === `readonly ${b}`) return true

  const baseParts = splitTopLevelUnion(b)
  const currParts = splitTopLevelUnion(c)
  if (baseParts.length > 1 || currParts.length > 1) {
    return baseParts.every(bp => currParts.some(cp => isTsParamTypeCompatible(bp, cp)))
  }

  return false
}

/**
 * Covariant return compatibility: every value returned by `currType` must be valid where `baseType` was expected.
 */
function isTsReturnTypeCompatible(baseType, currType) {
  const b = stripOuterParens(baseType)
  const c = stripOuterParens(currType)
  if (b === c) return true
  if (b === "any" || b === "unknown" || b === "void") return true
  if (c === "never") return true
  if (b === `readonly ${c}`) return true

  const baseProm = unwrapPromiseType(b)
  const currProm = unwrapPromiseType(c)
  if (baseProm !== null && currProm !== null) {
    return isTsReturnTypeCompatible(baseProm, currProm)
  }

  const baseParts = splitTopLevelUnion(b)
  const currParts = splitTopLevelUnion(c)
  if (baseParts.length > 1 || currParts.length > 1) {
    return currParts.every(cp => baseParts.some(bp => isTsReturnTypeCompatible(bp, cp)))
  }

  return false
}

function getSigAsyncMode(sig) {
  if (sig.asyncMode) return sig.asyncMode
  return sig.isAsync ? "async" : "sync"
}

function isTsParamsCompatible(baseParams, currParams) {
  if (!Array.isArray(baseParams) || !Array.isArray(currParams)) return true

  const baseRestIdx = baseParams.findIndex(p => p.rest)
  const currRestIdx = currParams.findIndex(p => p.rest)
  const baseFixed = baseRestIdx === -1 ? baseParams : baseParams.slice(0, baseRestIdx)
  const currFixed = currRestIdx === -1 ? currParams : currParams.slice(0, currRestIdx)
  const baseRest = baseRestIdx === -1 ? null : baseParams[baseRestIdx]
  const currRest = currRestIdx === -1 ? null : currParams[currRestIdx]

  for (let i = 0; i < baseFixed.length; i++) {
    const bp = baseFixed[i]
    if (i < currFixed.length) {
      const cp = currFixed[i]
      const effectiveCurrType = cp.optional ? `${cp.type} | undefined` : cp.type
      if (!isTsParamTypeCompatible(bp.type, effectiveCurrType)) return false
    } else if (currRest) {
      const restElem = unwrapArrayElementType(currRest.type)
      if (!isTsParamTypeCompatible(bp.type, restElem)) return false
    } else {
      return false
    }
  }

  if (baseRest) {
    if (!currRest) return false
    const baseElem = unwrapArrayElementType(baseRest.type)
    const currElem = unwrapArrayElementType(currRest.type)
    for (let i = baseFixed.length; i < currFixed.length; i++) {
      if (!isTsParamTypeCompatible(baseElem, currFixed[i].type)) return false
    }
    if (!isTsParamTypeCompatible(baseElem, currElem)) return false
  }

  return true
}

function isTsSignatureCompatible(baseSig, currSig, checkReturn = true) {
  if (checkReturn && getSigAsyncMode(baseSig) !== getSigAsyncMode(currSig)) return false
  if (currSig.minArgs > baseSig.minArgs) return false
  if (currSig.maxArgs !== null) {
    if (baseSig.maxArgs === null) return false
    if (currSig.maxArgs < baseSig.maxArgs) return false
  }
  if (!isTsParamsCompatible(baseSig.params, currSig.params)) return false
  if (checkReturn && baseSig.returnType !== undefined && currSig.returnType !== undefined) {
    if (!isTsReturnTypeCompatible(baseSig.returnType, currSig.returnType)) return false
  }
  return true
}

function formatTsSig(sig, includeReturn = true) {
  const max = sig.maxArgs === null ? "∞" : String(sig.maxArgs)
  const paramsStr = Array.isArray(sig.params)
    ? sig.params.map(p => `${p.rest ? "..." : ""}${p.type}${p.optional ? "?" : ""}`).join(", ")
    : `${sig.minArgs}..${max}`
  if (!includeReturn) return `(${paramsStr})`
  return `${getSigAsyncMode(sig)}(${paramsStr}) => ${sig.returnType ?? "?"}`
}

function compareTsSignatureSets(label, baseSigs, currSigs, breaking, additive, checkReturn = true) {
  const baseList = Array.isArray(baseSigs) ? baseSigs : []
  const currList = Array.isArray(currSigs) ? currSigs : []

  for (const baseSig of baseList) {
    const matched = currList.some(currSig => isTsSignatureCompatible(baseSig, currSig, checkReturn))
    if (!matched) {
      const currDesc = currList.length > 0
        ? currList.map(s => formatTsSig(s, checkReturn)).join(" | ")
        : "none"
      breaking.push(`${label}: baseline signature ${formatTsSig(baseSig, checkReturn)} has no compatible current signature (current: ${currDesc})`)
    }
  }

  for (const currSig of currList) {
    const exactBase = baseList.some(baseSig => signatureKey(baseSig, checkReturn) === signatureKey(currSig, checkReturn))
    if (!exactBase) {
      const strictlyWiderOrNew = baseList.length === 0
        || baseList.some(baseSig => isTsSignatureCompatible(baseSig, currSig, checkReturn))
        || currList.length > baseList.length
      if (strictlyWiderOrNew) {
        additive.push(`${label}: added/widened signature ${formatTsSig(currSig, checkReturn)}`)
      }
    }
  }
}

function compareTsPropertyMaps(label, baseProps = {}, currProps = {}, breaking, additive, options = {}) {
  const { rejectNewRequired = false } = options

  for (const name of Object.keys(baseProps).sort(asciiCompare)) {
    if (!Object.hasOwn(currProps, name)) {
      breaking.push(`${label}.${name}: property removed`)
      continue
    }
    const baseProp = baseProps[name]
    const currProp = currProps[name]
    if (baseProp.optional === true && currProp.optional === false) {
      breaking.push(`${label}.${name}: changed from optional to required`)
    }
    if (Array.isArray(baseProp.signatures) && baseProp.signatures.length > 0) {
      compareTsSignatureSets(`${label}.${name}`, baseProp.signatures, currProp.signatures ?? [], breaking, additive, true)
    } else if (Array.isArray(currProp.signatures) && currProp.signatures.length > 0) {
      additive.push(`${label}.${name}: added call signature`)
    }
  }

  for (const name of Object.keys(currProps).sort(asciiCompare)) {
    if (!Object.hasOwn(baseProps, name)) {
      if (rejectNewRequired && currProps[name].optional === false) {
        breaking.push(`${label}.${name}: added new required property`)
      } else {
        const optNote = currProps[name].optional ? "optional property" : "property"
        additive.push(`${label}.${name}: added ${optNote}`)
      }
    }
  }
}

function isMemberCoveredBySet(member, currSet) {
  if (currSet.has(member)) return true
  if (currSet.has("unknown") || currSet.has("any")) return true
  // Widening a literal union to its primitive supertype (e.g. "a" | "b" -> string or "a" | "b" | string)
  if ((member.startsWith('"') && member.endsWith('"')) || (member.startsWith("'") && member.endsWith("'"))) {
    if (currSet.has("string")) return true
  }
  if (/^-?\d+(?:\.\d+)?$/.test(member) && currSet.has("number")) return true
  if ((member === "true" || member === "false") && currSet.has("boolean")) return true
  return false
}

function compareMembersList(label, baseMembers = [], currMembers = [], breaking, additive) {
  const baseSet = new Set(baseMembers)
  const currSet = new Set(currMembers)
  for (const member of [...baseSet].sort(asciiCompare)) {
    if (!isMemberCoveredBySet(member, currSet)) {
      breaking.push(`${label}: removed member ${member}`)
    }
  }
  for (const member of [...currSet].sort(asciiCompare)) {
    if (!baseSet.has(member)) {
      additive.push(`${label}: added member ${member}`)
    }
  }
}

function compareTsSymbol(label, baseSym, currSym, breaking, additive) {
  if (baseSym.hasValue === true && currSym.hasValue === false) {
    breaking.push(`${label}: runtime value export removed (changed to type-only export)`)
  } else if (baseSym.hasValue === false && currSym.hasValue === true) {
    additive.push(`${label}: added runtime value export`)
  }

  if (baseSym.kind !== currSym.kind) {
    breaking.push(`${label}: kind changed from "${baseSym.kind}" to "${currSym.kind}"`)
    return
  }

  switch (baseSym.kind) {
    case "function":
      compareTsSignatureSets(label, baseSym.signatures, currSym.signatures, breaking, additive, true)
      return

    case "enum":
      compareMembersList(label, baseSym.members, currSym.members, breaking, additive)
      return

    case "class":
      compareTsSignatureSets(`${label}.constructor`, baseSym.constructors, currSym.constructors, breaking, additive, false)
      compareTsPropertyMaps(label, baseSym.methods ?? {}, currSym.methods ?? {}, breaking, additive, { rejectNewRequired: false })
      compareTsPropertyMaps(label, baseSym.properties ?? {}, currSym.properties ?? {}, breaking, additive, { rejectNewRequired: false })
      compareTsPropertyMaps(`${label}.static`, baseSym.staticMethods ?? {}, currSym.staticMethods ?? {}, breaking, additive, { rejectNewRequired: false })
      compareTsPropertyMaps(`${label}.static`, baseSym.staticProperties ?? {}, currSym.staticProperties ?? {}, breaking, additive, { rejectNewRequired: false })
      return

    case "interface":
      compareTsPropertyMaps(label, baseSym.properties ?? {}, currSym.properties ?? {}, breaking, additive, { rejectNewRequired: true })
      if (Array.isArray(baseSym.signatures) && baseSym.signatures.length > 0) {
        compareTsSignatureSets(label, baseSym.signatures, currSym.signatures ?? [], breaking, additive, true)
      } else if (Array.isArray(currSym.signatures) && currSym.signatures.length > 0) {
        additive.push(`${label}: added call signature`)
      }
      return

    case "type": {
      const baseUnion = Array.isArray(baseSym.members)
        ? baseSym.members
        : Array.isArray(baseSym.unionMembers)
          ? baseSym.unionMembers
          : null
      const currUnion = Array.isArray(currSym.members)
        ? currSym.members
        : Array.isArray(currSym.unionMembers)
          ? currSym.unionMembers
          : currSym.type
            ? [currSym.type]
            : null
      if (baseUnion) {
        if (!currUnion) {
          breaking.push(`${label}: union members removed or changed to non-union type`)
        } else {
          compareMembersList(label, baseUnion, currUnion, breaking, additive)
        }
      }
      if (baseSym.variants) {
        const currVariants = currSym.variants ?? {}
        for (const tag of Object.keys(baseSym.variants).sort(asciiCompare)) {
          if (!Object.hasOwn(currVariants, tag)) continue
          compareTsPropertyMaps(
            `${label}[${baseSym.discriminant ?? "variant"}=${tag}]`,
            baseSym.variants[tag].properties ?? {},
            currVariants[tag].properties ?? {},
            breaking,
            additive,
            { rejectNewRequired: true },
          )
        }
      }
      if (baseSym.properties) {
        if (!currSym.properties) {
          breaking.push(`${label}: object properties removed`)
        } else {
          compareTsPropertyMaps(label, baseSym.properties, currSym.properties, breaking, additive, { rejectNewRequired: true })
        }
      }
      if (Array.isArray(baseSym.signatures) && baseSym.signatures.length > 0) {
        compareTsSignatureSets(label, baseSym.signatures, currSym.signatures ?? [], breaking, additive, true)
      }
      return
    }

    case "variable":
      if (baseSym.properties) {
        if (!currSym.properties) {
          breaking.push(`${label}: object properties removed`)
        } else {
          compareTsPropertyMaps(label, baseSym.properties, currSym.properties, breaking, additive, { rejectNewRequired: false })
        }
      } else if (currSym.properties) {
        additive.push(`${label}: added object properties`)
      }
      if (Array.isArray(baseSym.signatures) && baseSym.signatures.length > 0) {
        compareTsSignatureSets(label, baseSym.signatures, currSym.signatures ?? [], breaking, additive, true)
      }
      if (Array.isArray(baseSym.members)) {
        if (!Array.isArray(currSym.members)) {
          breaking.push(`${label}: tuple literal members removed`)
        } else {
          compareMembersList(label, baseSym.members, currSym.members, breaking, additive)
        }
      }
      return

    case "namespace": {
      const baseMembers = baseSym.members ?? {}
      const currMembers = currSym.members ?? {}
      for (const name of Object.keys(baseMembers).sort(asciiCompare)) {
        if (!Object.hasOwn(currMembers, name)) {
          breaking.push(`${label}.${name}: namespace member removed`)
        } else {
          compareTsSymbol(`${label}.${name}`, baseMembers[name], currMembers[name], breaking, additive)
        }
      }
      for (const name of Object.keys(currMembers).sort(asciiCompare)) {
        if (!Object.hasOwn(baseMembers, name)) {
          additive.push(`${label}.${name}: added namespace member`)
        }
      }
      return
    }
  }
}

function comparePyFunctionSig(label, baseSig, currSig, breaking, additive) {
  if (Boolean(baseSig.isAsync) !== Boolean(currSig.isAsync)) {
    breaking.push(
      `${label}: async mismatch (baseline isAsync=${Boolean(baseSig.isAsync)}, current isAsync=${Boolean(currSig.isAsync)})`,
    )
  }

  if (currSig.minPosArgs > baseSig.minPosArgs) {
    breaking.push(`${label}: minPosArgs increased from ${baseSig.minPosArgs} to ${currSig.minPosArgs}`)
  } else if (currSig.minPosArgs < baseSig.minPosArgs) {
    additive.push(`${label}: minPosArgs relaxed from ${baseSig.minPosArgs} to ${currSig.minPosArgs}`)
  }

  const baseHasVarArgs = baseSig.hasVarArgs ?? (baseSig.maxPosArgs === null)
  const currHasVarArgs = currSig.hasVarArgs ?? (currSig.maxPosArgs === null)

  if (baseHasVarArgs && !currHasVarArgs) {
    breaking.push(`${label}: removed *args (maxPosArgs narrowed from unbounded to ${currSig.maxPosArgs})`)
  } else if (baseSig.maxPosArgs !== null && currSig.maxPosArgs !== null && currSig.maxPosArgs < baseSig.maxPosArgs) {
    breaking.push(`${label}: maxPosArgs decreased from ${baseSig.maxPosArgs} to ${currSig.maxPosArgs}`)
  } else if (
    baseSig.maxPosArgs !== null
    && (currSig.maxPosArgs === null || currSig.maxPosArgs > baseSig.maxPosArgs)
  ) {
    const nextMax = currSig.maxPosArgs === null ? "unbounded" : String(currSig.maxPosArgs)
    additive.push(`${label}: maxPosArgs expanded from ${baseSig.maxPosArgs} to ${nextMax}`)
  }

  const baseReqKw = new Set(baseSig.requiredKwOnlyArgs ?? [])
  const currReqKw = new Set(currSig.requiredKwOnlyArgs ?? [])
  for (const arg of [...currReqKw].sort(asciiCompare)) {
    if (!baseReqKw.has(arg)) {
      breaking.push(`${label}: added required keyword-only argument "${arg}"`)
    }
  }
  for (const arg of [...baseReqKw].sort(asciiCompare)) {
    if (!currReqKw.has(arg)) {
      additive.push(`${label}: required keyword-only argument "${arg}" became optional`)
    }
  }

  if (baseSig.hasKwargs && !currSig.hasKwargs) {
    breaking.push(`${label}: removed **kwargs`)
  } else if (!baseSig.hasKwargs && currSig.hasKwargs) {
    additive.push(`${label}: added **kwargs`)
  }

  // Ordered parameter binding verification (catches swaps like f(x, y=None) -> f(y, x=None) and pos_or_kw -> posonly even with **kwargs).
  if (Array.isArray(baseSig.params) && Array.isArray(currSig.params)) {
    const basePos = baseSig.params.filter(p => p.kind === "posonly" || p.kind === "pos_or_kw")
    const currPos = currSig.params.filter(p => p.kind === "posonly" || p.kind === "pos_or_kw")
    const currKwByName = new Map(
      currSig.params.filter(p => p.kind === "pos_or_kw" || p.kind === "kwonly").map(p => [p.name, p]),
    )

    for (let i = 0; i < basePos.length; i++) {
      const bp = basePos[i]
      if (i < currPos.length) {
        const cp = currPos[i]
        if (bp.hasDefault && !cp.hasDefault) {
          breaking.push(`${label}: positional parameter "${bp.name}" at index ${i} changed from optional to required`)
        }
        if (bp.kind === "pos_or_kw") {
          if (cp.kind === "posonly") {
            breaking.push(`${label}: parameter "${bp.name}" changed from positional-or-keyword to positional-only`)
          } else if (cp.name !== bp.name) {
            breaking.push(`${label}: positional-or-keyword parameter at index ${i} changed from "${bp.name}" to "${cp.name}"`)
          }
        } else if (bp.kind === "posonly" && cp.kind === "pos_or_kw") {
          additive.push(`${label}: parameter "${cp.name}" at index ${i} relaxed from positional-only to positional-or-keyword`)
        }
      } else if (!currHasVarArgs) {
        // Already reported via maxPosArgs decrease.
      } else if (bp.kind === "pos_or_kw" && !currSig.hasKwargs && !currKwByName.has(bp.name)) {
        breaking.push(`${label}: parameter "${bp.name}" is no longer accepted by keyword`)
      }
    }

    for (const bp of baseSig.params.filter(p => p.kind === "kwonly")) {
      const match = currKwByName.get(bp.name)
      if (match) {
        if (baseHasVarArgs && match.kind === "pos_or_kw") {
          breaking.push(`${label}: keyword-only parameter "${bp.name}" moved before *args (breaks positional+keyword calls)`)
        }
        if (bp.hasDefault && !match.hasDefault) {
          breaking.push(`${label}: keyword-only parameter "${bp.name}" changed from optional to required`)
        }
      } else if (!currSig.hasKwargs) {
        breaking.push(`${label}: removed keyword-only parameter "${bp.name}" without **kwargs`)
      }
    }

    const baseNames = new Set(baseSig.params.map(p => p.name))
    for (const cp of currSig.params) {
      if (!baseNames.has(cp.name) && cp.hasDefault) {
        additive.push(`${label}: added optional parameter "${cp.name}"`)
      }
    }
    return
  }

  // Fallback for legacy signatures without ordered params array.
  const baseAccepted = new Set(baseSig.acceptedArgs ?? [])
  const currAccepted = new Set(currSig.acceptedArgs ?? [])
  if (!currSig.hasKwargs) {
    for (const arg of [...baseAccepted].sort(asciiCompare)) {
      if (!currAccepted.has(arg)) {
        breaking.push(`${label}: removed accepted argument "${arg}" without **kwargs`)
      }
    }
  }
  for (const arg of [...currAccepted].sort(asciiCompare)) {
    if (!baseAccepted.has(arg)) {
      additive.push(`${label}: added accepted argument "${arg}"`)
    }
  }
}

function comparePySymbol(label, baseSym, currSym, breaking, additive) {
  if (baseSym.kind !== currSym.kind) {
    breaking.push(`${label}: kind changed from "${baseSym.kind}" to "${currSym.kind}"`)
    return
  }

  if (baseSym.kind === "function" || baseSym.kind === "async_function") {
    comparePyFunctionSig(label, baseSym, currSym, breaking, additive)
    return
  }

  if (baseSym.kind === "class") {
    const baseCtor = Object.hasOwn(baseSym, "constructor") ? baseSym.constructor : undefined
    const currCtor = Object.hasOwn(currSym, "constructor") ? currSym.constructor : undefined
    if (baseCtor) {
      if (!currCtor) {
        breaking.push(`${label}.__init__: constructor removed`)
      } else {
        comparePyFunctionSig(`${label}.__init__`, baseCtor, currCtor, breaking, additive)
      }
    } else if (currCtor && !baseSym.isTypedDict && !baseSym.isDataclass) {
      if (currCtor.minPosArgs > 0 || (currCtor.requiredKwOnlyArgs ?? []).length > 0) {
        breaking.push(`${label}.__init__: added constructor requiring arguments`)
      } else {
        additive.push(`${label}.__init__: added optional constructor`)
      }
    }

    const baseMethods = baseSym.methods ?? {}
    const currMethods = currSym.methods ?? {}
    for (const name of Object.keys(baseMethods).sort(asciiCompare)) {
      if (!Object.hasOwn(currMethods, name)) {
        breaking.push(`${label}.${name}: method removed`)
      } else {
        comparePyFunctionSig(`${label}.${name}`, baseMethods[name], currMethods[name], breaking, additive)
      }
    }
    for (const name of Object.keys(currMethods).sort(asciiCompare)) {
      if (!Object.hasOwn(baseMethods, name)) {
        additive.push(`${label}.${name}: added method`)
      }
    }

    const rejectNewRequired = Boolean(baseSym.isTypedDict || currSym.isTypedDict || baseSym.isDataclass || currSym.isDataclass)
    const baseFields = baseSym.fields ?? {}
    const currFields = currSym.fields ?? {}
    for (const name of Object.keys(baseFields).sort(asciiCompare)) {
      if (!Object.hasOwn(currFields, name)) {
        breaking.push(`${label}.${name}: field removed`)
      } else if (baseFields[name].optional === true && currFields[name].optional === false) {
        breaking.push(`${label}.${name}: field changed from optional to required`)
      }
    }
    for (const name of Object.keys(currFields).sort(asciiCompare)) {
      if (!Object.hasOwn(baseFields, name)) {
        if (rejectNewRequired && currFields[name].optional === false) {
          breaking.push(`${label}.${name}: added new required field`)
        } else {
          additive.push(`${label}.${name}: added field`)
        }
      }
    }

    const baseProps = new Set(baseSym.properties ?? [])
    const currProps = new Set(currSym.properties ?? [])
    for (const prop of [...baseProps].sort(asciiCompare)) {
      if (!currProps.has(prop)) {
        breaking.push(`${label}.${prop}: property removed`)
      }
    }
    for (const prop of [...currProps].sort(asciiCompare)) {
      if (!baseProps.has(prop)) {
        additive.push(`${label}.${prop}: added property`)
      }
    }
    return
  }

  if (baseSym.kind === "variable") {
    const baseUnion = Array.isArray(baseSym.members)
      ? baseSym.members
      : Array.isArray(baseSym.unionMembers)
        ? baseSym.unionMembers
        : null
    const currUnion = Array.isArray(currSym.members)
      ? currSym.members
      : Array.isArray(currSym.unionMembers)
        ? currSym.unionMembers
        : null
    if (baseUnion) {
      if (!currUnion) {
        breaking.push(`${label}: union/literal members removed`)
      } else {
        compareMembersList(label, baseUnion, currUnion, breaking, additive)
      }
    }
  }
}

/**
 * Compare a baseline public API surface against a current surface monotonically.
 * Purely additive changes pass (`ok: true`); any breaking change or malformed baseline fails (`ok: false`).
 */
export function compareApiSurfaces(baseline, current) {
  const baseErrors = validateApiSurface(baseline, "baseline")
  const currErrors = validateApiSurface(current, "current")
  if (baseErrors.length > 0 || currErrors.length > 0) {
    return {
      ok: false,
      breaking: [...baseErrors, ...currErrors],
      additive: [],
    }
  }

  const breaking = []
  const additive = []

  const baseTs = baseline.typescript
  const currTs = current.typescript
  for (const subpath of Object.keys(baseTs).sort(asciiCompare)) {
    if (!Object.hasOwn(currTs, subpath)) {
      breaking.push(`TS ${subpath}: export subpath removed`)
      continue
    }
    const baseExports = baseTs[subpath]
    const currExports = currTs[subpath]
    for (const symName of Object.keys(baseExports).sort(asciiCompare)) {
      if (!Object.hasOwn(currExports, symName)) {
        breaking.push(`TS ${subpath}.${symName}: exported symbol removed`)
      } else {
        compareTsSymbol(`TS ${subpath}.${symName}`, baseExports[symName], currExports[symName], breaking, additive)
      }
    }
    for (const symName of Object.keys(currExports).sort(asciiCompare)) {
      if (!Object.hasOwn(baseExports, symName)) {
        additive.push(`TS ${subpath}.${symName}: added ${currExports[symName].kind} export`)
      }
    }
  }
  for (const subpath of Object.keys(currTs).sort(asciiCompare)) {
    if (!Object.hasOwn(baseTs, subpath)) {
      additive.push(`TS ${subpath}: added export subpath`)
    }
  }

  const basePy = baseline.python
  const currPy = current.python
  for (const modName of Object.keys(basePy).sort(asciiCompare)) {
    if (!Object.hasOwn(currPy, modName)) {
      breaking.push(`Python ${modName}: public module removed`)
      continue
    }
    const baseExports = basePy[modName]
    const currExports = currPy[modName]
    for (const symName of Object.keys(baseExports).sort(asciiCompare)) {
      if (!Object.hasOwn(currExports, symName)) {
        breaking.push(`Python ${modName}.${symName}: exported symbol removed`)
      } else {
        comparePySymbol(`Python ${modName}.${symName}`, baseExports[symName], currExports[symName], breaking, additive)
      }
    }
    for (const symName of Object.keys(currExports).sort(asciiCompare)) {
      if (!Object.hasOwn(baseExports, symName)) {
        additive.push(`Python ${modName}.${symName}: added ${currExports[symName].kind} export`)
      }
    }
  }
  for (const modName of Object.keys(currPy).sort(asciiCompare)) {
    if (!Object.hasOwn(basePy, modName)) {
      additive.push(`Python ${modName}: added public module`)
    }
  }

  return {
    ok: breaking.length === 0,
    breaking,
    additive,
  }
}

function countSurfaceStats(surface) {
  const tsSubpaths = Object.keys(surface.typescript ?? {})
  const tsSymbols = tsSubpaths.reduce((acc, key) => acc + Object.keys(surface.typescript[key] ?? {}).length, 0)
  const pyModules = Object.keys(surface.python ?? {})
  const pySymbols = pyModules.reduce((acc, key) => acc + Object.keys(surface.python[key] ?? {}).length, 0)
  return { tsSubpaths: tsSubpaths.length, tsSymbols, pyModules: pyModules.length, pySymbols }
}

function readBaselineFile(baselinePath) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(baselinePath, "utf8"))
  } catch (err) {
    return { ok: false, errors: [`Invalid JSON in baseline ${baselinePath}: ${err instanceof Error ? err.message : String(err)}`] }
  }
  const errors = validateApiSurface(parsed, "baseline")
  if (errors.length > 0) {
    return { ok: false, errors }
  }
  return { ok: true, baseline: parsed }
}

/**
 * Execute the API surface compatibility check (or baseline update).
 */
export function runCheckApiCompat(options = {}) {
  const start = performance.now()
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT)
  const baselinePath = options.baselinePath
    ? isAbsolute(options.baselinePath)
      ? options.baselinePath
      : resolve(repoRoot, options.baselinePath)
    : join(repoRoot, "api-surface.json")
  const update = Boolean(options.update)
  const allowBreaking = Boolean(options.allowBreaking)

  const current = extractApiSurface(repoRoot)
  const baselineExists = existsSync(baselinePath)

  if (update) {
    if (baselineExists) {
      const loaded = readBaselineFile(baselinePath)
      if (!loaded.ok) {
        if (!allowBreaking) {
          return {
            ok: false,
            updated: false,
            breaking: loaded.errors,
            additive: [],
            surface: current,
            baselinePath,
            elapsedMs: Math.round(performance.now() - start),
            error: "Refusing to overwrite malformed API surface baseline (pass --allow-breaking to force regeneration).",
          }
        }
        writeFileSync(baselinePath, JSON.stringify(current, null, 2) + "\n", "utf8")
        return {
          ok: true,
          updated: true,
          breaking: loaded.errors,
          additive: [],
          surface: current,
          baselinePath,
          elapsedMs: Math.round(performance.now() - start),
        }
      }

      const comparison = compareApiSurfaces(loaded.baseline, current)
      if (!comparison.ok && !allowBreaking) {
        return {
          ok: false,
          updated: false,
          breaking: comparison.breaking,
          additive: comparison.additive,
          surface: current,
          baselinePath,
          elapsedMs: Math.round(performance.now() - start),
          error: "Refusing to overwrite baseline with breaking public API changes (pass --allow-breaking for an explicitly approved breaking release).",
        }
      }
      writeFileSync(baselinePath, JSON.stringify(current, null, 2) + "\n", "utf8")
      return {
        ok: true,
        updated: true,
        breaking: comparison.breaking,
        additive: comparison.additive,
        surface: current,
        baselinePath,
        elapsedMs: Math.round(performance.now() - start),
      }
    }

    writeFileSync(baselinePath, JSON.stringify(current, null, 2) + "\n", "utf8")
    return {
      ok: true,
      updated: true,
      breaking: [],
      additive: [],
      surface: current,
      baselinePath,
      elapsedMs: Math.round(performance.now() - start),
    }
  }

  if (!baselineExists) {
    return {
      ok: false,
      updated: false,
      breaking: [`Missing API surface baseline file: ${baselinePath}`],
      additive: [],
      surface: current,
      baselinePath,
      elapsedMs: Math.round(performance.now() - start),
      error: `Missing API surface baseline file: ${baselinePath}. Generate it with --update.`,
    }
  }

  const loaded = readBaselineFile(baselinePath)
  if (!loaded.ok) {
    return {
      ok: false,
      updated: false,
      breaking: loaded.errors,
      additive: [],
      surface: current,
      baselinePath,
      elapsedMs: Math.round(performance.now() - start),
      error: `Malformed API surface baseline file: ${baselinePath}.`,
    }
  }

  const comparison = compareApiSurfaces(loaded.baseline, current)
  return {
    ok: comparison.ok,
    updated: false,
    breaking: comparison.breaking,
    additive: comparison.additive,
    surface: current,
    baselinePath,
    elapsedMs: Math.round(performance.now() - start),
  }
}

function parseCliArgs(argv) {
  const opts = {
    update: false,
    allowBreaking: false,
    repoRoot: DEFAULT_REPO_ROOT,
    baselinePath: undefined,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--update") {
      opts.update = true
    } else if (arg === "--allow-breaking") {
      opts.allowBreaking = true
    } else if (arg === "--baseline") {
      const next = argv[++i]
      if (!next) throw new Error("--baseline requires a file path argument")
      opts.baselinePath = next
    } else if (arg.startsWith("--baseline=")) {
      opts.baselinePath = arg.slice("--baseline=".length)
    } else if (arg === "--repo") {
      const next = argv[++i]
      if (!next) throw new Error("--repo requires a directory path argument")
      opts.repoRoot = next
    } else if (arg.startsWith("--repo=")) {
      opts.repoRoot = arg.slice("--repo=".length)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return opts
}

function isExecutedDirectly() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry))
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href
  }
}

if (isExecutedDirectly()) {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    const result = runCheckApiCompat(opts)
    const stats = countSurfaceStats(result.surface)

    if (!result.ok) {
      if (result.error) {
        process.stderr.write(`ERROR: ${result.error}\n`)
      }
      process.stderr.write(`Public API compatibility check FAILED (${result.breaking.length} breaking change${result.breaking.length === 1 ? "" : "s"}):\n`)
      for (const item of result.breaking) {
        process.stderr.write(`  - BREAKING: ${item}\n`)
      }
      if (result.additive.length > 0) {
        process.stderr.write(`Additive changes (${result.additive.length}):\n`)
        for (const item of result.additive) {
          process.stderr.write(`  + ADDITIVE: ${item}\n`)
        }
      }
      process.exit(1)
    }

    if (result.updated) {
      process.stdout.write(
        `Updated API surface baseline ${result.baselinePath} (${stats.tsSubpaths} TS subpaths / ${stats.tsSymbols} symbols, ${stats.pyModules} Python modules / ${stats.pySymbols} symbols, ${result.additive.length} additive, ${result.breaking.length} breaking) in ${result.elapsedMs}ms.\n`,
      )
    } else {
      process.stdout.write(
        `Public API surface compatible (${stats.tsSubpaths} TS subpaths / ${stats.tsSymbols} symbols, ${stats.pyModules} Python modules / ${stats.pySymbols} symbols, ${result.additive.length} additive) in ${result.elapsedMs}ms.\n`,
      )
      if (result.additive.length > 0) {
        for (const item of result.additive) {
          process.stdout.write(`  + ADDITIVE: ${item}\n`)
        }
      }
    }
  } catch (error) {
    process.stderr.write(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
