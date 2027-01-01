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
const VALID_PY_EXEC_MODES = new Set(["sync", "async", "generator", "async_generator"])
const VALID_PY_PARAM_KINDS = new Set(["posonly", "pos_or_kw", "kwonly"])
const NODE_ESM_CONDITIONS = new Set(["node", "node-addons", "import", "module-sync", "default"])
const TS_TYPES_CONDITIONS = new Set(["node", "node-addons", "import", "module-sync", "types", "default"])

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

function defineOwn(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function getOwn(obj, key) {
  return isPlainObject(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (isPlainObject(value)) {
    const out = {}
    for (const key of Object.keys(value).sort(asciiCompare)) {
      if (value[key] !== undefined) defineOwn(out, key, canonicalize(value[key]))
    }
    return out
  }
  return value
}

function computeCommonSourceDir(filePaths, fallbackDir) {
  const nonDts = filePaths.filter(f => !/\.d\.[cm]?ts$/i.test(f))
  const list = nonDts.length > 0 ? nonDts : filePaths
  if (list.length === 0) return fallbackDir
  const splitPaths = list.map(f => dirname(resolve(f)).split(sep))
  let common = splitPaths[0]
  for (let i = 1; i < splitPaths.length; i++) {
    const cur = splitPaths[i]
    let len = 0
    while (len < common.length && len < cur.length && common[len] === cur[len]) len++
    common = common.slice(0, len)
  }
  return common.length > 0 ? (common.join(sep) || sep) : fallbackDir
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
  const rootDir = parsed.options.rootDir
    ? resolve(repoRoot, parsed.options.rootDir)
    : computeCommonSourceDir(fileNames, resolve(repoRoot, "src"))
  const outDir = parsed.options.outDir
    ? resolve(repoRoot, parsed.options.outDir)
    : rootDir
  const declarationDir = parsed.options.declarationDir
    ? resolve(repoRoot, parsed.options.declarationDir)
    : outDir

  // Respect effective TypeScript compiler emission flags (noEmit, emitDeclarationOnly, declaration).
  const noEmit = Boolean(parsed.options.noEmit)
  const emitsJs = !noEmit && !parsed.options.emitDeclarationOnly
  const emitsDts = !noEmit && Boolean(parsed.options.declaration || parsed.options.composite)

  const emittedJsToSource = new Map()
  const emittedDtsToSource = new Map()

  for (const srcPath of fileNames) {
    const rel = relative(rootDir, srcPath)
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue
    const lower = rel.toLowerCase()
    if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) {
      emittedDtsToSource.set(srcPath, srcPath)
      continue
    }

    let jsRel = null
    let dtsRel = null
    if (lower.endsWith(".mts")) {
      const stem = rel.slice(0, -4)
      jsRel = `${stem}.mjs`
      dtsRel = `${stem}.d.mts`
    } else if (lower.endsWith(".cts")) {
      const stem = rel.slice(0, -4)
      jsRel = `${stem}.cjs`
      dtsRel = `${stem}.d.cts`
    } else if (lower.endsWith(".tsx")) {
      const stem = rel.slice(0, -4)
      jsRel = `${stem}.js`
      dtsRel = `${stem}.d.ts`
    } else if (lower.endsWith(".ts")) {
      const stem = rel.slice(0, -3)
      jsRel = `${stem}.js`
      dtsRel = `${stem}.d.ts`
    }

    if (jsRel && emitsJs) {
      emittedJsToSource.set(resolve(outDir, jsRel), srcPath)
    }
    if (dtsRel && emitsDts) {
      emittedDtsToSource.set(resolve(declarationDir, dtsRel), srcPath)
    }
  }

  return {
    configPath,
    fileNames,
    fileSet,
    rootDir,
    outDir,
    declarationDir,
    emitsJs,
    emitsDts,
    emittedJsToSource,
    emittedDtsToSource,
    rawOptions: parsed.options,
    options: { ...parsed.options, noEmit: true, skipLibCheck: true },
  }
}

function validatePackageExportTargetSyntax(subpath, condPathStr, target) {
  if (typeof target !== "string" || !target.startsWith("./")) {
    throw new Error(
      `Export subpath "${subpath}" (${condPathStr} -> "${target}") must be a relative package target starting with "./".`,
    )
  }
  const rest = target.slice(2)
  if (!rest || target.includes("\\")) {
    throw new Error(`Export subpath "${subpath}" (${condPathStr} -> "${target}") has invalid package target syntax.`)
  }
  const segments = rest.split("/")
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === ".." || seg === "node_modules") {
      throw new Error(
        `Export subpath "${subpath}" (${condPathStr} -> "${target}") contains disallowed path segment "${seg}".`,
      )
    }
  }
}

function isArrayIndexKey(key) {
  return /^(?:0|[1-9][0-9]*)$/.test(key) && Number(key) <= 0xfffffffe
}

function validateExportConditionTree(subpath, entry, ancestry = []) {
  if (entry === null || typeof entry === "string") return
  if (Array.isArray(entry)) {
    for (const item of entry) {
      validateExportConditionTree(subpath, item, ancestry)
    }
    return
  }
  if (isPlainObject(entry)) {
    for (const key of Object.keys(entry)) {
      if (isArrayIndexKey(key)) {
        throw new Error(
          `Export subpath "${subpath}" contains invalid numeric condition key "${key}" (ERR_INVALID_PACKAGE_CONFIG).`,
        )
      }
      if (key.startsWith(".")) {
        throw new Error(
          `Export subpath "${subpath}" contains invalid subpath key "${key}" nested inside condition object (ERR_INVALID_PACKAGE_CONFIG).`,
        )
      }
      validateExportConditionTree(subpath, entry[key], [...ancestry, key])
    }
    return
  }
  throw new Error(
    `Export subpath "${subpath}" (${ancestry.join(".") || "root"}) has invalid export target type "${typeof entry}" (ERR_INVALID_PACKAGE_CONFIG).`,
  )
}

/**
 * Collect all leaf string targets in an exports entry while preserving full enclosing condition ancestry.
 */
function collectExportLeafTargets(entry, out = [], ancestry = []) {
  if (entry === null || entry === undefined) return out
  if (typeof entry === "string") {
    const path = ancestry.length > 0 ? ancestry : ["default"]
    out.push({ path, pathKey: path.join("."), leafCondition: path[path.length - 1], target: entry })
    return out
  }
  if (Array.isArray(entry)) {
    for (const item of entry) collectExportLeafTargets(item, out, ancestry)
    return out
  }
  if (isPlainObject(entry)) {
    for (const key of Object.keys(entry)) {
      collectExportLeafTargets(entry[key], out, [...ancestry, key])
    }
  }
  return out
}

/**
 * Simulate Node.js PACKAGE_TARGET_RESOLVE condition tree walking in exact key order.
 * Empty arrays (or arrays with no valid matched target) resolve to null/blocked without falling through to later sibling keys.
 */
function resolveExportConditionTree(entry, activeConditions, ancestry = []) {
  if (entry === null) {
    return { blocked: true, target: null, path: ancestry }
  }
  if (typeof entry === "string") {
    return { blocked: false, target: entry, path: ancestry.length > 0 ? ancestry : ["default"] }
  }
  if (Array.isArray(entry)) {
    if (entry.length === 0) {
      return { blocked: true, target: null, path: ancestry }
    }
    for (const item of entry) {
      const res = resolveExportConditionTree(item, activeConditions, ancestry)
      if (res.target !== null) return res
    }
    return { blocked: true, target: null, path: ancestry }
  }
  if (isPlainObject(entry)) {
    for (const key of Object.keys(entry)) {
      if (!activeConditions.has(key)) continue
      const res = resolveExportConditionTree(entry[key], activeConditions, [...ancestry, key])
      if (res.blocked || res.target !== null) return res
    }
    return { blocked: false, target: null, path: ancestry }
  }
  return { blocked: true, target: null, path: ancestry }
}

function mapExportTargetToSource(repoRoot, subpath, condPathKey, leafCondition, target, buildConfig) {
  validatePackageExportTargetSyntax(subpath, condPathKey, target)
  if (target.includes("*")) {
    throw new Error(`Unsupported wildcard TypeScript export subpath "${subpath}" (${condPathKey} -> "${target}")`)
  }

  const absTarget = resolve(repoRoot, target)
  const isTypesCondition = leafCondition === "types"

  if (isTypesCondition) {
    const srcFromDts = buildConfig.emittedDtsToSource.get(absTarget)
    if (srcFromDts) return srcFromDts
    throw new Error(
      `Export subpath "${subpath}" (${condPathKey} -> "${target}") does not match any declaration file emitted by ${buildConfig.configPath}.`,
    )
  }

  const srcFromJs = buildConfig.emittedJsToSource.get(absTarget)
  if (srcFromJs) return srcFromJs
  throw new Error(
    `Export subpath "${subpath}" (${condPathKey} -> "${target}") does not match any runtime JavaScript file emitted by ${buildConfig.configPath}.`,
  )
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
    const someSubpath = keys.some(k => k.startsWith("."))
    const allSubpath = keys.every(k => k.startsWith("."))
    if (someSubpath && !allSubpath) {
      throw new Error(`package.json "exports" cannot mix subpath keys and condition keys (ERR_INVALID_PACKAGE_CONFIG).`)
    }
    if (!allSubpath && keys.some(isArrayIndexKey)) {
      throw new Error(`package.json "exports" contains invalid numeric condition key (ERR_INVALID_PACKAGE_CONFIG).`)
    }
    exportsMap = allSubpath ? exportsField : { ".": exportsField }
  } else {
    return []
  }

  const resolved = []
  const subpaths = Object.keys(exportsMap).sort(asciiCompare)
  for (const subpath of subpaths) {
    const entry = exportsMap[subpath]
    if (entry === null || entry === undefined) continue
    validateExportConditionTree(subpath, entry)
    const leaves = collectExportLeafTargets(entry)
    if (leaves.length === 0) {
      if (Array.isArray(entry) && entry.length === 0) {
        throw new Error(`Export subpath "${subpath}" resolves to empty fallback array [] (ERR_PACKAGE_PATH_NOT_EXPORTED).`)
      }
      continue
    }

    // Skip non-TS JSON exports (including wildcard .json exports like "./schemas/*.json").
    if (subpath.endsWith(".json") || leaves.every(t => t.target.endsWith(".json"))) {
      continue
    }

    const nonJsonLeaves = leaves.filter(t => !t.target.endsWith(".json"))
    if (nonJsonLeaves.length === 0) continue

    // Validate Node ESM runtime resolution under active Node ESM conditions (preserving nested ancestry & null blocks).
    const nodeEsmResolution = resolveExportConditionTree(entry, NODE_ESM_CONDITIONS)
    if (nodeEsmResolution.blocked || !nodeEsmResolution.target) {
      const foundPaths = nonJsonLeaves.map(t => t.pathKey).join(", ")
      throw new Error(
        `Export subpath "${subpath}" does not resolve to a Node ESM runtime target under conditions (node/import/default); found: ${foundPaths}.`,
      )
    }

    // Validate EVERY declared non-JSON leaf target (syntax, actual emitted artifact, and source consistency).
    const resolvedByLeaf = []
    for (const leaf of nonJsonLeaves) {
      const sourcePath = mapExportTargetToSource(
        repoRoot,
        subpath,
        leaf.pathKey,
        leaf.leafCondition,
        leaf.target,
        buildConfig,
      )
      resolvedByLeaf.push({ ...leaf, sourcePath })
    }

    // Ensure the resolved Node ESM target itself maps to an emitted JS file matching the same source.
    const nodeEsmSource = mapExportTargetToSource(
      repoRoot,
      subpath,
      nodeEsmResolution.path.join("."),
      nodeEsmResolution.path[nodeEsmResolution.path.length - 1],
      nodeEsmResolution.target,
      buildConfig,
    )

    // If a `types` condition exists anywhere, verify TS NodeNext resolution also finds a valid declaration target.
    if (nonJsonLeaves.some(leaf => leaf.leafCondition === "types")) {
      const tsTypesResolution = resolveExportConditionTree(entry, TS_TYPES_CONDITIONS)
      if (!tsTypesResolution.target || tsTypesResolution.path[tsTypesResolution.path.length - 1] !== "types") {
        throw new Error(
          `Export subpath "${subpath}" declares a "types" condition that is unreachable under NodeNext resolution.`,
        )
      }
    }

    for (const item of resolvedByLeaf) {
      if (item.sourcePath !== nodeEsmSource) {
        throw new Error(
          `Export subpath "${subpath}" has inconsistent targets: ${nodeEsmResolution.path.join(".")} ("${nodeEsmResolution.target}" -> ${nodeEsmSource}) != ${item.pathKey} ("${item.target}" -> ${item.sourcePath}).`,
        )
      }
    }

    const conditions = [...new Set(resolvedByLeaf.map(r => r.pathKey))].sort(asciiCompare)
    resolved.push({ subpath, sourcePath: nodeEsmSource, conditions })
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

function extractTypeParametersFromSignature(checker, sig) {
  const tps = sig.getTypeParameters() ?? []
  if (tps.length === 0) return []
  return tps.map(tp => {
    const name = tp.symbol?.getName() ?? formatType(checker, tp)
    const constraintType = checker.getBaseConstraintOfType(tp)
    const defaultType = checker.getDefaultFromTypeParameter(tp)
    return {
      name,
      constraint: constraintType ? formatType(checker, constraintType) : null,
      default: defaultType ? formatType(checker, defaultType) : null,
    }
  })
}

function extractTypeParametersFromSymbol(checker, sym) {
  const decls = sym.getDeclarations() ?? []
  for (const decl of decls) {
    if (
      (ts.isInterfaceDeclaration(decl) || ts.isClassDeclaration(decl) || ts.isTypeAliasDeclaration(decl))
      && decl.typeParameters
      && decl.typeParameters.length > 0
    ) {
      return decl.typeParameters.map(tpDecl => ({
        name: tpDecl.name.text,
        constraint: tpDecl.constraint ? formatType(checker, checker.getTypeFromTypeNode(tpDecl.constraint)) : null,
        default: tpDecl.default ? formatType(checker, checker.getTypeFromTypeNode(tpDecl.default)) : null,
      }))
    }
  }
  return []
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
  const typeParams = extractTypeParametersFromSignature(checker, sig)

  const record = {
    minArgs,
    maxArgs,
    isAsync: asyncMode === "async",
    asyncMode,
    params,
    returnType: formatType(checker, returnType),
  }
  if (typeParams.length > 0) record.typeParams = typeParams
  return record
}

function signatureKey(sig, includeReturn = true) {
  const tpKey = (sig.typeParams ?? [])
    .map(tp => `${tp.name}${tp.constraint ? `<:${tp.constraint}` : ""}${tp.default ? `=${tp.default}` : ""}`)
    .join(",")
  const paramsKey = (sig.params ?? []).map(p => `${p.rest ? "..." : ""}${p.optional ? "?" : ""}:${p.type}`).join(",")
  return includeReturn
    ? `<${tpKey}>|${sig.asyncMode}|${sig.minArgs}|${sig.maxArgs}|(${paramsKey})=>${sig.returnType}`
    : `<${tpKey}>|${sig.minArgs}|${sig.maxArgs}|(${paramsKey})`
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
    const rec = { minArgs: full.minArgs, maxArgs: full.maxArgs, params: full.params }
    if (full.typeParams && full.typeParams.length > 0) rec.typeParams = full.typeParams
    return rec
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

function isPropertyReadonly(prop) {
  if (!prop) return false
  if (Boolean(prop.flags & ts.SymbolFlags.GetAccessor) && !Boolean(prop.flags & ts.SymbolFlags.SetAccessor)) {
    return true
  }
  const checkFlags = /** @type {any} */ (prop).links?.checkFlags ?? /** @type {any} */ (prop).checkFlags ?? 0
  if (checkFlags & 8) return true // ts.CheckFlags.Readonly (mapped Readonly<T>, `as const`)
  if (checkFlags & 16) return false // ts.CheckFlags.Readwrite (mapped `-readonly`)
  const decls = prop.getDeclarations() ?? []
  if (
    decls.length > 0
    && decls.every(d => ts.canHaveModifiers(d) && Boolean(ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Readonly))
  ) {
    return true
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
    const readonly = isPropertyReadonly(prop)
    const propAnchor = prop.valueDeclaration ?? prop.declarations?.[0] ?? anchorNode
    const propType = checker.getTypeOfSymbolAtLocation(prop, propAnchor)
    const typeStr = formatType(checker, propType)
    const signatures = extractCallSignaturesOfType(checker, propType, propAnchor)
    const desc = signatures.length > 0
      ? { optional, readonly, type: typeStr, signatures }
      : { optional, readonly, type: typeStr }
    entries.push([name, desc])
  }

  entries.sort(([a], [b]) => asciiCompare(a, b))
  for (const [name, desc] of entries) {
    defineOwn(out, name, desc)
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

function formatUnionConstituents(checker, types, visited = new Set()) {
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

  for (const constituent of types) {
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

function extractUnionMembers(checker, type, visited = new Set()) {
  if (!type || !type.isUnion() || visited.has(type)) return null
  visited.add(type)
  return formatUnionConstituents(checker, type.types, visited)
}

function extractDiscriminatedUnion(checker, type, anchorNode) {
  if (!type.isUnion() || type.types.length < 2) return null

  const objectBranches = []
  const otherBranches = []
  for (const branch of type.types) {
    if (Boolean(branch.flags & ts.TypeFlags.Object) && !checker.isArrayType(branch) && !checker.isTupleType(branch)) {
      const map = new Map()
      for (const prop of checker.getPropertiesOfType(branch)) {
        if (isNonPublicMember(prop)) continue
        map.set(prop.getName(), prop)
      }
      objectBranches.push({ branch, map })
    } else {
      otherBranches.push(branch)
    }
  }

  if (objectBranches.length < 2) return null

  const keyCounts = new Map()
  for (const { map } of objectBranches) {
    for (const [k, prop] of map.entries()) {
      if (prop.flags & ts.SymbolFlags.Optional) continue
      const propAnchor = prop.valueDeclaration ?? prop.declarations?.[0] ?? anchorNode
      const propType = checker.getTypeOfSymbolAtLocation(prop, propAnchor)
      if (!isLiteralConstituent(propType)) continue
      keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1)
    }
  }

  const candidateKeys = [...keyCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => (b[1] - a[1]) || asciiCompare(a[0], b[0]))
    .map(([k]) => k)

  for (const key of candidateKeys) {
    const tagged = []
    const untagged = [...otherBranches]
    const seenTags = new Set()
    let duplicateTag = false

    for (const { branch, map } of objectBranches) {
      const prop = map.get(key)
      if (!prop || (prop.flags & ts.SymbolFlags.Optional)) {
        untagged.push(branch)
        continue
      }
      const propAnchor = prop.valueDeclaration ?? prop.declarations?.[0] ?? anchorNode
      const propType = checker.getTypeOfSymbolAtLocation(prop, propAnchor)
      if (!isLiteralConstituent(propType)) {
        untagged.push(branch)
        continue
      }
      const tag = formatType(checker, propType)
      if (seenTags.has(tag)) {
        duplicateTag = true
        break
      }
      seenTags.add(tag)
      tagged.push([tag, branch])
    }

    if (!duplicateTag && tagged.length >= 2) {
      tagged.sort(([a], [b]) => asciiCompare(a, b))
      const variants = {}
      for (const [tag, branch] of tagged) {
        defineOwn(variants, tag, {
          properties: extractObjectProperties(checker, branch, anchorNode),
        })
      }
      const result = {
        discriminant: key,
        members: tagged.map(([tag]) => tag),
        variants,
      }
      if (untagged.length > 0) {
        result.extraMembers = formatUnionConstituents(checker, untagged)
      }
      return result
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
  const setterNames = new Set()
  for (const prop of objLiteral.properties) {
    if (ts.isSetAccessorDeclaration(prop)) {
      const n = getObjectLiteralPropertyName(checker, prop.name)
      if (n !== null) setterNames.add(n)
    }
  }

  for (const prop of objLiteral.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const spreadType = checker.getTypeAtLocation(prop.expression)
      const spreadProps = extractObjectProperties(checker, spreadType, prop)
      for (const k of Object.keys(spreadProps)) {
        entries.set(k, spreadProps[k])
      }
      continue
    }

    const name = getObjectLiteralPropertyName(checker, prop.name)
    if (name === null) continue

    const declaredProp = declaredType ? checker.getPropertyOfType(declaredType, name) : undefined
    let declaredSigs = []
    let declaredPropTypeStr = null
    if (declaredProp) {
      const declAnchor = declaredProp.valueDeclaration ?? declaredProp.declarations?.[0] ?? anchorNode
      const declaredPropType = checker.getTypeOfSymbolAtLocation(declaredProp, declAnchor)
      declaredPropTypeStr = formatType(checker, declaredPropType)
      declaredSigs = extractCallSignaturesOfType(checker, declaredPropType, declAnchor)
    }

    let implSigs = []
    let implPropTypeStr = null
    if (ts.isMethodDeclaration(prop)) {
      const implSig = checker.getSignatureFromDeclaration(prop)
      if (implSig) implSigs = [extractCallSignature(checker, implSig, prop)]
      implPropTypeStr = formatType(checker, checker.getTypeAtLocation(prop))
    } else if (ts.isPropertyAssignment(prop)) {
      const initType = checker.getTypeAtLocation(prop.initializer)
      implPropTypeStr = formatType(checker, initType)
      implSigs = extractCallSignaturesOfType(checker, initType, prop.initializer)
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      const initType = checker.getTypeAtLocation(prop.name)
      implPropTypeStr = formatType(checker, initType)
      implSigs = extractCallSignaturesOfType(checker, initType, prop.name)
    } else if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
      implPropTypeStr = formatType(checker, checker.getTypeAtLocation(prop))
    }

    let finalSigs = []
    if (declaredSigs.length > 0 && implSigs.length > 0) {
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

    const readonly = declaredProp
      ? isPropertyReadonly(declaredProp)
      : (ts.isGetAccessorDeclaration(prop) && !setterNames.has(name))

    const typeStr = declaredPropTypeStr ?? implPropTypeStr ?? "unknown"
    entries.set(
      name,
      finalSigs.length > 0
        ? { optional: false, readonly, type: typeStr, signatures: finalSigs }
        : { optional: false, readonly, type: typeStr },
    )
  }

  const out = {}
  for (const key of [...entries.keys()].sort(asciiCompare)) {
    defineOwn(out, key, entries.get(key))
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

function isAmbientNode(node) {
  let cur = node
  while (cur && !ts.isSourceFile(cur)) {
    if (ts.canHaveModifiers(cur) && (ts.getCombinedModifierFlags(cur) & ts.ModifierFlags.Ambient)) {
      return true
    }
    cur = cur.parent
  }
  return false
}

/**
 * Determine whether a resolved TS symbol actually emits a runtime JS binding (not ambient `declare`,
 * not `.d.ts`-only, not bodyless overload-only, not erased `const enum`).
 */
function hasEmittedRuntimeDeclaration(sym, compilerOptions) {
  if (!(sym.flags & ts.SymbolFlags.Value)) return false
  const decls = sym.getDeclarations() ?? []
  if (decls.length === 0) return false

  for (const decl of decls) {
    const sf = decl.getSourceFile()
    if (sf && sf.isDeclarationFile) continue
    if (isAmbientNode(decl)) continue

    if (ts.isFunctionDeclaration(decl)) {
      if (decl.body) return true
      continue
    }
    if (ts.isClassDeclaration(decl)) return true
    if (ts.isVariableDeclaration(decl)) return true
    if (ts.isEnumDeclaration(decl)) {
      const isConstEnum = ts.canHaveModifiers(decl)
        && Boolean(ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Const)
      if (!isConstEnum || compilerOptions?.preserveConstEnums) return true
      continue
    }
    if (ts.isSourceFile(decl)) return true
    if (ts.isExportAssignment(decl)) return true
    if (ts.isModuleDeclaration(decl)) {
      if (sym.flags & ts.SymbolFlags.ValueModule) return true
      continue
    }
  }
  return false
}

/**
 * Compute the set of export names that have a live emitted runtime JS binding on `sourceFile`.
 * Handles `export type { x }`, `export { type x }`, `import type { x }; export { x }`,
 * `export type * as ns`, `export type * from "..."`, and ambient `export declare ...` statements.
 */
function collectRuntimeExportNames(checker, sourceFile, compilerOptions, seenFiles = new Set()) {
  if (!sourceFile || seenFiles.has(sourceFile)) return new Set()
  seenFiles.add(sourceFile)

  const runtimeNames = new Set()
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile)
  if (!moduleSymbol) return runtimeNames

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
    if (!hasEmittedRuntimeDeclaration(targetSym, compilerOptions)) continue

    const typeOnlyDecl = typeof checker.getTypeOnlyAliasDeclaration === "function"
      ? checker.getTypeOnlyAliasDeclaration(rawSym)
      : undefined
    if (typeOnlyDecl) continue

    const declaredInThisFile = (rawSym.declarations ?? []).some(d => d.getSourceFile() === sourceFile)
    if (declaredInThisFile) {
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

  for (const targetSf of starValueModules) {
    for (const name of collectRuntimeExportNames(checker, targetSf, compilerOptions, seenFiles)) {
      runtimeNames.add(name)
    }
  }

  return runtimeNames
}

function extractTsSymbol(
  program,
  checker,
  rawSym,
  sourceFile,
  runtimeExportNames,
  compilerOptions,
  visitedNamespaces = new Set(),
) {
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
    const typeParams = extractTypeParametersFromSymbol(checker, sym)

    const methods = {}
    const properties = {}
    const instanceProps = checker.getPropertiesOfType(instanceType)
    const instEntries = []
    for (const prop of instanceProps) {
      if (isNonPublicMember(prop)) continue
      const name = formatPropertyName(prop)
      const optional = Boolean(prop.flags & ts.SymbolFlags.Optional)
      const readonly = isPropertyReadonly(prop)
      const propAnchor = prop.valueDeclaration ?? prop.declarations?.[0] ?? anchorNode
      const propType = checker.getTypeOfSymbolAtLocation(prop, propAnchor)
      const typeStr = formatType(checker, propType)
      const signatures = extractCallSignaturesOfType(checker, propType, propAnchor)
      const isMethodDecl = (prop.getDeclarations() ?? []).some(d => ts.isMethodDeclaration(d) || ts.isMethodSignature(d))
      instEntries.push({ name, optional, readonly, type: typeStr, signatures, isMethod: isMethodDecl || signatures.length > 0 })
    }
    instEntries.sort((a, b) => asciiCompare(a.name, b.name))
    for (const item of instEntries) {
      if (item.isMethod && item.signatures.length > 0) {
        defineOwn(methods, item.name, { optional: item.optional, readonly: item.readonly, type: item.type, signatures: item.signatures })
      } else {
        defineOwn(properties, item.name, { optional: item.optional, readonly: item.readonly, type: item.type })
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
      const readonly = isPropertyReadonly(prop)
      const propAnchor = prop.valueDeclaration ?? prop.declarations?.[0] ?? anchorNode
      const propType = checker.getTypeOfSymbolAtLocation(prop, propAnchor)
      const typeStr = formatType(checker, propType)
      const signatures = extractCallSignaturesOfType(checker, propType, propAnchor)
      const isMethodDecl = (prop.getDeclarations() ?? []).some(d => ts.isMethodDeclaration(d) || ts.isMethodSignature(d))
      staticEntries.push({ name, optional, readonly, type: typeStr, signatures, isMethod: isMethodDecl || signatures.length > 0 })
    }
    staticEntries.sort((a, b) => asciiCompare(a.name, b.name))
    for (const item of staticEntries) {
      if (item.isMethod && item.signatures.length > 0) {
        defineOwn(staticMethods, item.name, { optional: item.optional, readonly: item.readonly, type: item.type, signatures: item.signatures })
      } else {
        defineOwn(staticProperties, item.name, { optional: item.optional, readonly: item.readonly, type: item.type })
      }
    }

    const record = { kind: "class", hasValue, constructors, methods, properties }
    if (typeParams.length > 0) record.typeParams = typeParams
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

  // 4. Namespace / Module value (with cycle detection + recursive runtime-export analysis)
  if (
    (sym.flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule))
    && !(sym.flags & (ts.SymbolFlags.Variable | ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias))
  ) {
    if (visitedNamespaces.has(sym)) {
      return { kind: "namespace", hasValue, cycle: true }
    }
    const nextVisited = new Set(visitedNamespaces)
    nextVisited.add(sym)

    const targetSf = sym.valueDeclaration && ts.isSourceFile(sym.valueDeclaration)
      ? sym.valueDeclaration
      : sym.declarations?.find(ts.isSourceFile)

    let nsRuntime = new Set()
    if (hasValue) {
      if (targetSf) {
        nsRuntime = collectRuntimeExportNames(checker, targetSf, compilerOptions)
      } else {
        for (const child of checker.getExportsOfModule(sym)) {
          const typeOnlyDecl = typeof checker.getTypeOnlyAliasDeclaration === "function"
            ? checker.getTypeOnlyAliasDeclaration(child)
            : undefined
          if (typeOnlyDecl) continue
          const childTarget = (child.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(child) : child
          if (hasEmittedRuntimeDeclaration(childTarget, compilerOptions)) nsRuntime.add(child.getName())
        }
      }
    }

    const members = {}
    const nsExports = checker.getExportsOfModule(sym)
    for (const child of [...nsExports].sort((a, b) => asciiCompare(a.getName(), b.getName()))) {
      defineOwn(
        members,
        child.getName(),
        extractTsSymbol(program, checker, child, targetSf ?? sourceFile, nsRuntime, compilerOptions, nextVisited),
      )
    }
    return { kind: "namespace", hasValue, members }
  }

  // 5. Variable / Constant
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

    const callSigs = extractCallSignaturesOfType(checker, varType, anchorNode)
    if (callSigs.length > 0) {
      const ownProps = extractObjectProperties(checker, varType, anchorNode, { excludeDefaultLibrary: true, program })
      if (Object.keys(ownProps).length === 0) {
        return { kind: "function", hasValue, signatures: callSigs }
      }
      return { kind: "variable", hasValue, signatures: callSigs, properties: ownProps }
    }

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
    const typeParams = extractTypeParametersFromSymbol(checker, sym)
    const record = { kind: "interface", hasValue: false, properties }
    if (typeParams.length > 0) record.typeParams = typeParams
    if (callSigs.length > 0) record.signatures = callSigs
    return record
  }

  // 7. Type Alias
  if (sym.flags & ts.SymbolFlags.TypeAlias) {
    const aliasType = checker.getDeclaredTypeOfSymbol(sym)
    const typeParams = extractTypeParametersFromSymbol(checker, sym)
    const withTypeParams = record => (typeParams.length > 0 ? { ...record, typeParams } : record)

    const literalMembers = extractLiteralMembers(checker, aliasType)
    if (literalMembers) {
      return withTypeParams({ kind: "type", hasValue: false, members: literalMembers })
    }

    const discUnion = extractDiscriminatedUnion(checker, aliasType, anchorNode)
    if (discUnion) {
      const rec = {
        kind: "type",
        hasValue: false,
        discriminant: discUnion.discriminant,
        members: discUnion.members,
        variants: discUnion.variants,
      }
      if (discUnion.extraMembers && discUnion.extraMembers.length > 0) {
        rec.extraMembers = discUnion.extraMembers
      }
      return withTypeParams(rec)
    }

    const callSigs = extractCallSignaturesOfType(checker, aliasType, anchorNode)
    if (callSigs.length > 0 && !aliasType.isUnion()) {
      const ownProps = extractObjectProperties(checker, aliasType, anchorNode, { excludeDefaultLibrary: true, program })
      return withTypeParams({ kind: "type", hasValue: false, signatures: callSigs, properties: ownProps })
    }

    if (aliasType.isUnion()) {
      const unionMembers = extractUnionMembers(checker, aliasType)
      if (unionMembers && unionMembers.length > 0) {
        return withTypeParams({ kind: "type", hasValue: false, unionMembers })
      }
    }

    if (!aliasType.isUnion() && isPlainObjectType(checker, aliasType)) {
      const properties = extractObjectProperties(checker, aliasType, anchorNode)
      return withTypeParams({ kind: "type", hasValue: false, properties })
    }

    return withTypeParams({
      kind: "type",
      hasValue: false,
      type: formatType(checker, aliasType),
    })
  }

  return { kind: "variable", hasValue }
}

function extractTsApiSurfaceDetailed(repoRoot = DEFAULT_REPO_ROOT) {
  const root = resolve(repoRoot)
  const buildConfig = loadTsBuildConfig(root)
  const subpaths = resolveExportSubpaths(root, buildConfig)
  if (subpaths.length === 0) return { typescript: {}, typescriptConditions: {} }

  const program = ts.createProgram({
    rootNames: buildConfig.fileNames,
    options: buildConfig.options,
  })
  const checker = program.getTypeChecker()
  const surface = {}
  const conditions = {}

  for (const { subpath, sourcePath, conditions: subpathConditions } of subpaths) {
    const sourceFile = program.getSourceFile(sourcePath)
    if (!sourceFile) {
      throw new Error(`TypeScript program did not load source file for export subpath "${subpath}": ${sourcePath}`)
    }
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile)
    const runtimeExportNames = collectRuntimeExportNames(checker, sourceFile, buildConfig.rawOptions)
    const visited = moduleSymbol ? new Set([moduleSymbol]) : new Set()
    const exportsMap = {}
    if (moduleSymbol) {
      const exported = [...checker.getExportsOfModule(moduleSymbol)].sort((a, b) =>
        asciiCompare(a.getName(), b.getName()),
      )
      for (const rawSym of exported) {
        defineOwn(
          exportsMap,
          rawSym.getName(),
          extractTsSymbol(
            program,
            checker,
            rawSym,
            sourceFile,
            runtimeExportNames,
            buildConfig.rawOptions,
            visited,
          ),
        )
      }
    }
    defineOwn(surface, subpath, exportsMap)
    defineOwn(conditions, subpath, subpathConditions)
  }

  return {
    typescript: canonicalize(surface),
    typescriptConditions: canonicalize(conditions),
  }
}

/**
 * Extract the public TypeScript API surface across all ESM subpaths declared in package.json exports.
 * @param {string} repoRoot
 */
export function extractTsApiSurface(repoRoot = DEFAULT_REPO_ROOT) {
  return extractTsApiSurfaceDetailed(repoRoot).typescript
}

const PYTHON_AST_EXTRACTOR = String.raw`
import ast
import json
import sys
from pathlib import Path

KNOWN_STDLIB_BASES = {
    "object", "Exception", "BaseException", "ValueError", "TypeError", "RuntimeError",
    "KeyError", "LookupError", "OSError", "TypedDict", "Generic", "Protocol", "ABC",
    "Enum", "IntEnum", "StrEnum", "NamedTuple",
}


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
        if isinstance(dec, ast.Name) and dec.id in ("property", "cached_property"):
            return "getter"
        if isinstance(dec, ast.Attribute) and dec.attr == "cached_property":
            return "getter"
        if isinstance(dec, ast.Attribute) and dec.attr in ("setter", "deleter"):
            return dec.attr
    return None


def is_public_python_method(name):
    if name == "__init__":
        return False
    if name.startswith("__") and name.endswith("__") and len(name) > 4:
        return True
    return not name.startswith("_")


def body_has_yield(node):
    """Detect yield / yield from in a function/lambda body without descending into nested scopes."""
    stack = [node.body] if isinstance(node, ast.Lambda) else list(node.body)
    while stack:
        cur = stack.pop()
        if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        if isinstance(cur, (ast.Yield, ast.YieldFrom)):
            return True
        for child in ast.iter_child_nodes(cur):
            stack.append(child)
    return False


def classify_python_exec_mode(node):
    is_async_def = isinstance(node, ast.AsyncFunctionDef)
    has_yield = body_has_yield(node)
    if is_async_def:
        return "async_generator" if has_yield else "async"
    return "generator" if has_yield else "sync"


def extract_function_sig(node, is_method=False):
    decs = decorator_names(node.decorator_list) if is_method and not isinstance(node, ast.Lambda) else set()
    is_static = "staticmethod" in decs
    posonly = list(node.args.posonlyargs)
    regular = list(node.args.args)
    defaults = list(node.args.defaults)
    pos_all = posonly + regular
    has_varargs = node.args.vararg is not None
    missing_receiver = False

    if is_method and not is_static:
        if pos_all:
            if posonly:
                posonly = posonly[1:]
            else:
                regular = regular[1:]
            pos_all = posonly + regular
        elif not has_varargs:
            missing_receiver = True

    total_pos = len(pos_all)
    num_defaults = min(len(defaults), total_pos)
    first_default_idx = total_pos - num_defaults
    min_pos = first_default_idx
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
    exec_mode = classify_python_exec_mode(node)
    record = {
        "execMode": exec_mode,
        "isAsync": exec_mode == "async",
        "params": params,
        "minPosArgs": min_pos,
        "maxPosArgs": max_pos,
        "requiredKwOnlyArgs": required_kwonly,
        "acceptedArgs": accepted,
        "hasVarArgs": has_varargs,
        "hasKwargs": node.args.kwarg is not None,
    }
    if missing_receiver:
        record["missingReceiver"] = True
    return record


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
    exec_mode = target_record.get("execMode", "async" if target_record.get("isAsync") else "sync")

    return {
        "kind": target_record["kind"],
        "execMode": exec_mode,
        "isAsync": exec_mode == "async",
        "params": new_params,
        "minPosArgs": min_pos,
        "maxPosArgs": max_pos,
        "requiredKwOnlyArgs": req_kw,
        "acceptedArgs": accepted,
        "hasVarArgs": has_varargs,
        "hasKwargs": bool(target_record.get("hasKwargs", False)),
    }


def scan_nested_all_mutations(node, module_name):
    """Fail closed on any conditional or nested assignment/mutation targeting __all__ outside def/class scopes."""
    stack = [node]
    while stack:
        cur = stack.pop()
        if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        if isinstance(cur, ast.Name) and cur.id == "__all__" and isinstance(cur.ctx, (ast.Store, ast.Del)):
            raise RuntimeError(f"{module_name}: unsupported conditional or nested mutation of __all__")
        if isinstance(cur, ast.Subscript) and isinstance(cur.value, ast.Name) and cur.value.id == "__all__" and isinstance(cur.ctx, (ast.Store, ast.Del)):
            raise RuntimeError(f"{module_name}: unsupported conditional or nested subscript mutation of __all__")
        if isinstance(cur, ast.Call) and isinstance(cur.func, ast.Attribute) and isinstance(cur.func.value, ast.Name) and cur.func.value.id == "__all__":
            raise RuntimeError(f"{module_name}: unsupported conditional or nested call __all__.{cur.func.attr}()")
        for child in ast.iter_child_nodes(cur):
            stack.append(child)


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
            scan_nested_all_mutations(node.value, module_name)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            if node.target.id == "__all__":
                if node.value is None:
                    raise RuntimeError(f"{module_name}: __all__ annotation without literal value is unsupported")
                all_names = parse_all_strings(node.value, module_name)
            else:
                defs[node.target.id] = ("variable", node.value)
            if node.value is not None:
                scan_nested_all_mutations(node.value, module_name)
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
        else:
            scan_nested_all_mutations(node, module_name)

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

    def resolve_class_ref(mod_name, path, name, seen=None):
        seen = set() if seen is None else set(seen)
        key = (mod_name, name)
        if key in seen:
            return ("cycle", None, None)
        seen.add(key)

        idx = load_module(mod_name, path)
        if name in idx["local_classes"]:
            return ("class", (mod_name, path), idx["local_classes"][name])
        if name in idx["rel_imports"]:
            level, target_mod, imported_name = idx["rel_imports"][name]
            t_mod, t_path = resolve_relative_module(pkg_root, mod_name, idx["is_pkg"], level, target_mod)
            if t_mod and t_path:
                return resolve_class_ref(t_mod, t_path, imported_name, seen)
        if name == "TypedDict":
            return ("typed_dict", None, None)
        if name in KNOWN_STDLIB_BASES:
            return ("known", None, None)
        return ("unknown", None, None)

    def extract_base_name(base_expr):
        if isinstance(base_expr, ast.Name):
            return base_expr.id
        if isinstance(base_expr, ast.Attribute):
            return base_expr.attr
        if isinstance(base_expr, ast.Subscript):
            return extract_base_name(base_expr.value)
        return None

    def compute_c3_mro(mod_name, path, cls_node, resolving=None):
        cls_key = (mod_name, cls_node.name)
        resolving = set() if resolving is None else set(resolving)
        if cls_key in resolving:
            raise RuntimeError(f"{mod_name}.{cls_node.name}: cyclic class inheritance")
        next_resolving = resolving | {cls_key}

        is_td = False
        is_dc = "dataclass" in decorator_names(cls_node.decorator_list)
        direct_resolved = []
        base_mros = []
        has_unknown_base = False

        for base_expr in cls_node.bases:
            bname = extract_base_name(base_expr)
            if bname is None:
                has_unknown_base = True
                continue
            kind, target_loc, target_node = resolve_class_ref(mod_name, path, bname)
            if kind == "typed_dict":
                is_td = True
            elif kind == "known":
                continue
            elif kind == "class":
                t_mod, t_path = target_loc
                b_mro, b_td, b_dc, b_unk = compute_c3_mro(t_mod, t_path, target_node, next_resolving)
                if b_td:
                    is_td = True
                if b_dc:
                    is_dc = True
                if b_unk:
                    has_unknown_base = True
                t_key = (t_mod, target_node.name)
                direct_resolved.append((t_key, t_mod, t_path, target_node))
                base_mros.append(b_mro)
            elif kind == "cycle":
                raise RuntimeError(f"{mod_name}.{cls_node.name}: cyclic class inheritance via '{bname}'")
            else:
                has_unknown_base = True

        self_entry = (cls_key, mod_name, path, cls_node)
        seqs = [list(m) for m in base_mros] + [list(direct_resolved)]
        mro = [self_entry]
        while True:
            seqs = [s for s in seqs if s]
            if not seqs:
                break
            candidate = None
            for seq in seqs:
                head = seq[0]
                head_key = head[0]
                if all(all(item[0] != head_key for item in s[1:]) for s in seqs):
                    candidate = head
                    break
            if candidate is None:
                raise RuntimeError(f"{mod_name}.{cls_node.name}: inconsistent Python C3 MRO")
            mro.append(candidate)
            cand_key = candidate[0]
            for seq in seqs:
                if seq[0][0] == cand_key:
                    seq.pop(0)

        return mro, is_td, is_dc, has_unknown_base

    def extract_class_record(mod_name, path, cls_node):
        mro, is_td, is_dc, has_unknown_base = compute_c3_mro(mod_name, path, cls_node)

        own_has_init = any(
            (isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and stmt.name == "__init__")
            or (isinstance(stmt, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "__init__" for t in stmt.targets))
            for stmt in cls_node.body
        )
        if has_unknown_base and not own_has_init and len(cls_node.bases) > 1:
            raise RuntimeError(f"{mod_name}.{cls_node.name}: cannot statically determine __init__ MRO across unknown external base class")

        # Merge __init__, methods (including public __dunder__ protocols), fields, and @property descriptors
        # along reversed C3 MRO (least-derived to most-derived), applying full class-namespace shadowing!
        init_sig = None
        methods = {}
        fields = {}
        properties = {}

        def collect_target_names(target):
            names = []
            if isinstance(target, ast.Name):
                names.append(target.id)
            elif isinstance(target, (ast.Tuple, ast.List)):
                for elt in target.elts:
                    names.extend(collect_target_names(elt))
            elif isinstance(target, ast.Starred):
                names.extend(collect_target_names(target.value))
            return names

        def shadow_name(name):
            nonlocal init_sig
            if name == "__init__":
                init_sig = None
            methods.pop(name, None)
            properties.pop(name, None)

        def shadow_nested_bindings(root_node):
            stack = [root_node]
            while stack:
                cur = stack.pop()
                if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    shadow_name(cur.name)
                    continue
                if isinstance(cur, ast.Lambda):
                    continue
                if isinstance(cur, ast.Name) and isinstance(cur.ctx, (ast.Store, ast.Del)):
                    shadow_name(cur.id)
                elif isinstance(cur, ast.Import):
                    for alias in cur.names:
                        shadow_name(alias.asname or alias.name.split(".")[0])
                elif isinstance(cur, ast.ImportFrom):
                    for alias in cur.names:
                        if alias.name != "*":
                            shadow_name(alias.asname or alias.name)
                for child in ast.iter_child_nodes(cur):
                    stack.append(child)

        for _, _, _, m_node in reversed(mro):
            total_false = is_typed_dict_total_false(m_node)
            for stmt in m_node.body:
                if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
                    name = stmt.target.id
                    if stmt.value is not None:
                        shadow_nested_bindings(stmt.value)
                        if name == "__init__":
                            init_sig = extract_function_sig(stmt.value, is_method=True) if isinstance(stmt.value, ast.Lambda) else None
                        else:
                            shadow_name(name)
                    if name.startswith("_"):
                        continue
                    if is_dc and is_classvar_annotation(stmt.annotation):
                        continue
                    if is_td:
                        optional = typed_dict_field_optional(stmt.annotation, total_false)
                    elif is_dc:
                        optional = is_dataclass_field_optional(stmt.value)
                    else:
                        optional = stmt.value is not None
                    fields[name] = {"optional": optional}
                elif isinstance(stmt, ast.Assign):
                    shadow_nested_bindings(stmt.value)
                    val = stmt.value
                    for target in stmt.targets:
                        if isinstance(target, ast.Name):
                            name = target.id
                            if name == "__init__":
                                if isinstance(val, ast.Lambda):
                                    init_sig = extract_function_sig(val, is_method=True)
                                elif isinstance(val, ast.Name) and val.id in methods:
                                    init_sig = methods[val.id]
                                else:
                                    init_sig = None
                                continue
                            if isinstance(val, ast.Lambda) and is_public_python_method(name):
                                methods[name] = extract_function_sig(val, is_method=True)
                                properties.pop(name, None)
                            elif isinstance(val, ast.Name) and val.id in methods and is_public_python_method(name):
                                methods[name] = methods[val.id]
                                properties.pop(name, None)
                            elif isinstance(val, ast.Name) and val.id in properties and not name.startswith("_"):
                                properties[name] = properties[val.id]
                                methods.pop(name, None)
                            else:
                                shadow_name(name)
                        else:
                            for bound_name in collect_target_names(target):
                                shadow_name(bound_name)
                elif isinstance(stmt, ast.AugAssign):
                    shadow_nested_bindings(stmt.value)
                    for bound_name in collect_target_names(stmt.target):
                        shadow_name(bound_name)
                elif isinstance(stmt, ast.Delete):
                    for target in stmt.targets:
                        for bound_name in collect_target_names(target):
                            shadow_name(bound_name)
                elif isinstance(stmt, ast.Import):
                    for alias in stmt.names:
                        shadow_name(alias.asname or alias.name.split(".")[0])
                elif isinstance(stmt, ast.ImportFrom):
                    for alias in stmt.names:
                        if alias.name != "*":
                            shadow_name(alias.asname or alias.name)
                elif isinstance(stmt, ast.ClassDef):
                    shadow_name(stmt.name)
                elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    prop_kind = is_property_accessor(stmt.decorator_list)
                    if stmt.name == "__init__":
                        if prop_kind is not None:
                            shadow_name("__init__")
                        else:
                            init_sig = extract_function_sig(stmt, is_method=True)
                        continue
                    if prop_kind == "getter":
                        # Always remove any shadowed inherited method before applying property visibility filtering.
                        methods.pop(stmt.name, None)
                        if not stmt.name.startswith("_"):
                            getter_sig = extract_function_sig(stmt, is_method=True)
                            prop_desc = {"execMode": getter_sig["execMode"]}
                            if (
                                getter_sig.get("missingReceiver")
                                or getter_sig["minPosArgs"] > 0
                                or len(getter_sig["requiredKwOnlyArgs"]) > 0
                            ):
                                prop_desc["invalidGetter"] = True
                            properties[stmt.name] = prop_desc
                        continue
                    if prop_kind is not None:
                        methods.pop(stmt.name, None)
                        continue
                    if is_public_python_method(stmt.name):
                        methods[stmt.name] = extract_function_sig(stmt, is_method=True)
                        properties.pop(stmt.name, None)
                    else:
                        shadow_name(stmt.name)
                else:
                    shadow_nested_bindings(stmt)

        record = {
            "kind": "class",
            "methods": {k: methods[k] for k in sorted(methods)},
        }
        if is_td:
            record["isTypedDict"] = True
        if is_dc:
            record["isDataclass"] = True
        if init_sig is not None:
            record["constructor"] = init_sig
        if fields:
            record["fields"] = {k: fields[k] for k in sorted(fields)}
        if properties:
            record["properties"] = {k: properties[k] for k in sorted(properties)}
        return record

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
                return extract_class_record(mod_name, path, node)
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
  const { typescript, typescriptConditions } = extractTsApiSurfaceDetailed(root)
  return canonicalize({
    schemaVersion: SCHEMA_VERSION,
    typescript,
    typescriptConditions,
    python: extractPythonApiSurface(root),
  })
}

function expectedTsArityFromParams(params) {
  let hasRest = false
  let fixedBeforeRest = 0
  let minBeforeRest = 0
  let requiredAfterRest = 0
  for (const p of params) {
    if (p.rest) {
      hasRest = true
      continue
    }
    if (!hasRest) {
      fixedBeforeRest++
      if (!p.optional) minBeforeRest = fixedBeforeRest
    } else if (!p.optional) {
      requiredAfterRest++
    }
  }
  return {
    minArgs: minBeforeRest + requiredAfterRest,
    maxArgs: hasRest ? null : fixedBeforeRest,
  }
}

/**
 * Strictly validate an ApiSurface payload (fail closed on `{}`, incomplete nested signatures, or malformed baselines).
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
  if (!isPlainObject(surface.typescriptConditions)) {
    errors.push(`${label}: missing or invalid "typescriptConditions" object section`)
  }
  if (errors.length > 0) return errors

  const tsSubpaths = Object.keys(surface.typescript)
  for (const subpath of tsSubpaths) {
    if (!Object.hasOwn(surface.typescriptConditions, subpath)) {
      errors.push(`${label}.typescriptConditions["${subpath}"]: missing condition list for TS subpath`)
    }
  }
  for (const [subpath, conds] of Object.entries(surface.typescriptConditions)) {
    if (!Object.hasOwn(surface.typescript, subpath)) {
      errors.push(`${label}.typescriptConditions["${subpath}"]: extra entry not present in typescript`)
    }
    if (!Array.isArray(conds) || conds.length === 0 || !conds.every(c => typeof c === "string" && c.length > 0)) {
      errors.push(`${label}.typescriptConditions["${subpath}"]: expected non-empty string[]`)
    }
  }

  function validateTypeParams(path, tps) {
    if (!Array.isArray(tps)) {
      errors.push(`${path}: expected typeParams array`)
      return
    }
    for (let i = 0; i < tps.length; i++) {
      const tp = tps[i]
      if (
        !isPlainObject(tp)
        || typeof tp.name !== "string"
        || tp.name.trim().length === 0
        || (tp.constraint !== null && typeof tp.constraint !== "string")
        || (tp.default !== null && typeof tp.default !== "string")
      ) {
        errors.push(`${path}[${i}]: expected { name: string, constraint: string|null, default: string|null }`)
      }
    }
  }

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
    if (Number.isInteger(sig.minArgs) && Number.isInteger(sig.maxArgs) && sig.minArgs > sig.maxArgs) {
      errors.push(`${path}: minArgs (${sig.minArgs}) cannot exceed maxArgs (${sig.maxArgs})`)
    }
    if (!Array.isArray(sig.params)) {
      errors.push(`${path}.params: required array`)
    } else {
      let restCount = 0
      let paramsValid = true
      for (let i = 0; i < sig.params.length; i++) {
        const p = sig.params[i]
        if (
          !isPlainObject(p)
          || typeof p.optional !== "boolean"
          || typeof p.rest !== "boolean"
          || typeof p.type !== "string"
          || p.type.trim().length === 0
          || (p.rest && p.optional)
        ) {
          errors.push(`${path}.params[${i}]: expected { optional: boolean, rest: boolean, type: non-empty string }`)
          paramsValid = false
        } else if (p.rest) {
          restCount++
        }
      }
      if (restCount > 1) {
        errors.push(`${path}.params: cannot contain multiple rest parameters`)
        paramsValid = false
      }
      if (paramsValid && Number.isInteger(sig.minArgs) && (sig.maxArgs === null || Number.isInteger(sig.maxArgs))) {
        const expected = expectedTsArityFromParams(sig.params)
        if (sig.minArgs !== expected.minArgs || sig.maxArgs !== expected.maxArgs) {
          errors.push(
            `${path}: arity (${sig.minArgs}..${sig.maxArgs}) inconsistent with params (${expected.minArgs}..${expected.maxArgs})`,
          )
        }
      }
    }
    if (Object.hasOwn(sig, "typeParams")) {
      validateTypeParams(`${path}.typeParams`, sig.typeParams)
    }
    if (requireReturn) {
      if (!VALID_ASYNC_MODES.has(sig.asyncMode)) {
        errors.push(`${path}.asyncMode: required one of "sync" | "async" | "mixed", got ${JSON.stringify(sig.asyncMode)}`)
      }
      if (typeof sig.isAsync !== "boolean") {
        errors.push(`${path}.isAsync: required boolean, got ${JSON.stringify(sig.isAsync)}`)
      } else if (VALID_ASYNC_MODES.has(sig.asyncMode) && sig.isAsync !== (sig.asyncMode === "async")) {
        errors.push(`${path}.isAsync: inconsistent with asyncMode "${sig.asyncMode}"`)
      }
      if (typeof sig.returnType !== "string" || sig.returnType.trim().length === 0) {
        errors.push(`${path}.returnType: required non-empty string`)
      }
    }
  }

  function validateTsPropMap(path, props) {
    if (!isPlainObject(props)) {
      errors.push(`${path}: expected properties object`)
      return
    }
    for (const propName of Object.keys(props)) {
      const desc = props[propName]
      if (!isPlainObject(desc) || typeof desc.optional !== "boolean") {
        errors.push(`${path}.${propName}: expected property descriptor with boolean optional`)
        continue
      }
      if (typeof desc.readonly !== "boolean") {
        errors.push(`${path}.${propName}.readonly: required boolean`)
      }
      if (typeof desc.type !== "string" || desc.type.trim().length === 0) {
        errors.push(`${path}.${propName}.type: required non-empty string`)
      }
      if (Object.hasOwn(desc, "signatures")) {
        if (!Array.isArray(desc.signatures) || desc.signatures.length === 0) {
          errors.push(`${path}.${propName}.signatures: expected non-empty array`)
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
    if (Object.hasOwn(rec, "typeParams")) {
      validateTypeParams(`${path}.typeParams`, rec.typeParams)
    }
    if (rec.kind === "function" && (!Array.isArray(rec.signatures) || rec.signatures.length === 0)) {
      errors.push(`${path}.signatures: expected non-empty array for function symbol`)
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
    if (rec.kind === "namespace") {
      if (rec.cycle !== true && !isPlainObject(rec.members)) {
        errors.push(`${path}.members: expected object (or cycle: true) for namespace symbol`)
      }
    }
    if (rec.kind === "type") {
      const hasPayload = Object.hasOwn(rec, "members")
        || Object.hasOwn(rec, "unionMembers")
        || Object.hasOwn(rec, "properties")
        || Object.hasOwn(rec, "signatures")
        || (typeof rec.type === "string" && rec.type.trim().length > 0)
      if (!hasPayload) {
        errors.push(`${path}: type symbol must define members, unionMembers, properties, signatures, or type`)
      }
    }
    if (rec.kind === "variable") {
      const hasPayload = Object.hasOwn(rec, "properties")
        || Object.hasOwn(rec, "signatures")
        || Object.hasOwn(rec, "members")
        || (typeof rec.type === "string" && rec.type.trim().length > 0)
      if (!hasPayload) {
        errors.push(`${path}: variable symbol must define properties, signatures, members, or type`)
      }
    }
    if (Object.hasOwn(rec, "signatures")) {
      if (!Array.isArray(rec.signatures)) errors.push(`${path}.signatures: expected array`)
      else rec.signatures.forEach((s, idx) => validateTsSig(`${path}.signatures[${idx}]`, s, true))
    }
    if (Object.hasOwn(rec, "constructors")) {
      if (!Array.isArray(rec.constructors)) errors.push(`${path}.constructors: expected array`)
      else rec.constructors.forEach((s, idx) => validateTsSig(`${path}.constructors[${idx}]`, s, false))
    }
    if (Object.hasOwn(rec, "properties")) validateTsPropMap(`${path}.properties`, rec.properties)
    if (Object.hasOwn(rec, "methods")) validateTsPropMap(`${path}.methods`, rec.methods)
    if (Object.hasOwn(rec, "staticProperties")) validateTsPropMap(`${path}.staticProperties`, rec.staticProperties)
    if (Object.hasOwn(rec, "staticMethods")) validateTsPropMap(`${path}.staticMethods`, rec.staticMethods)
    if (rec.kind === "namespace" && Object.hasOwn(rec, "members")) {
      if (!isPlainObject(rec.members)) errors.push(`${path}.members: expected namespace member object`)
      else {
        for (const k of Object.keys(rec.members)) validateTsSymbol(`${path}.${k}`, rec.members[k])
      }
    } else if (Object.hasOwn(rec, "members") && (!Array.isArray(rec.members) || !rec.members.every(m => typeof m === "string"))) {
      errors.push(`${path}.members: expected string[]`)
    }
    if (Object.hasOwn(rec, "extraMembers") && (!Array.isArray(rec.extraMembers) || !rec.extraMembers.every(m => typeof m === "string"))) {
      errors.push(`${path}.extraMembers: expected string[]`)
    }
    if (Object.hasOwn(rec, "unionMembers") && (!Array.isArray(rec.unionMembers) || !rec.unionMembers.every(m => typeof m === "string"))) {
      errors.push(`${path}.unionMembers: expected string[]`)
    }
    if (Object.hasOwn(rec, "variants")) {
      if (!isPlainObject(rec.variants)) errors.push(`${path}.variants: expected object`)
      else {
        for (const tag of Object.keys(rec.variants)) {
          const v = rec.variants[tag]
          if (!isPlainObject(v) || !isPlainObject(v.properties)) {
            errors.push(`${path}.variants[${tag}]: expected { properties }`)
          } else {
            validateTsPropMap(`${path}.variants[${tag}].properties`, v.properties)
          }
        }
      }
    }
  }

  for (const subpath of Object.keys(surface.typescript)) {
    const exportsMap = surface.typescript[subpath]
    if (!isPlainObject(exportsMap)) {
      errors.push(`${label}.typescript["${subpath}"]: expected export map object`)
      continue
    }
    for (const symName of Object.keys(exportsMap)) {
      validateTsSymbol(`${label}.typescript["${subpath}"].${symName}`, exportsMap[symName])
    }
  }

  function validatePySig(path, sig) {
    if (!isPlainObject(sig)) {
      errors.push(`${path}: expected Python signature object`)
      return
    }
    if (!VALID_PY_EXEC_MODES.has(sig.execMode)) {
      errors.push(`${path}.execMode: required one of "sync" | "async" | "generator" | "async_generator", got ${JSON.stringify(sig.execMode)}`)
    }
    if (typeof sig.isAsync !== "boolean") {
      errors.push(`${path}.isAsync: expected boolean`)
    } else if (VALID_PY_EXEC_MODES.has(sig.execMode) && sig.isAsync !== (sig.execMode === "async")) {
      errors.push(`${path}.isAsync: inconsistent with execMode "${sig.execMode}"`)
    }
    if (!Number.isInteger(sig.minPosArgs) || sig.minPosArgs < 0) errors.push(`${path}.minPosArgs: expected non-negative integer`)
    if (sig.maxPosArgs !== null && (!Number.isInteger(sig.maxPosArgs) || sig.maxPosArgs < 0)) {
      errors.push(`${path}.maxPosArgs: expected non-negative integer or null`)
    }
    if (typeof sig.hasVarArgs !== "boolean") errors.push(`${path}.hasVarArgs: expected boolean`)
    else if (sig.hasVarArgs !== (sig.maxPosArgs === null)) {
      errors.push(`${path}.hasVarArgs: inconsistent with maxPosArgs (${sig.maxPosArgs})`)
    }
    if (!Array.isArray(sig.requiredKwOnlyArgs) || !sig.requiredKwOnlyArgs.every(s => typeof s === "string")) {
      errors.push(`${path}.requiredKwOnlyArgs: expected string[]`)
    }
    if (!Array.isArray(sig.acceptedArgs) || !sig.acceptedArgs.every(s => typeof s === "string")) {
      errors.push(`${path}.acceptedArgs: expected string[]`)
    }
    if (typeof sig.hasKwargs !== "boolean") errors.push(`${path}.hasKwargs: expected boolean`)
    if (Object.hasOwn(sig, "missingReceiver") && typeof sig.missingReceiver !== "boolean") {
      errors.push(`${path}.missingReceiver: expected boolean`)
    }
    if (!Array.isArray(sig.params)) {
      errors.push(`${path}.params: required array`)
    } else {
      let validParams = true
      for (let i = 0; i < sig.params.length; i++) {
        const p = sig.params[i]
        if (
          !isPlainObject(p)
          || typeof p.name !== "string"
          || p.name.length === 0
          || !VALID_PY_PARAM_KINDS.has(p.kind)
          || typeof p.hasDefault !== "boolean"
        ) {
          errors.push(`${path}.params[${i}]: expected { name, kind, hasDefault }`)
          validParams = false
        }
      }
      if (validParams && typeof sig.hasVarArgs === "boolean") {
        const pos = sig.params.filter(p => p.kind === "posonly" || p.kind === "pos_or_kw")
        const expMin = pos.filter(p => !p.hasDefault).length
        const expMax = sig.hasVarArgs ? null : pos.length
        if (sig.minPosArgs !== expMin || sig.maxPosArgs !== expMax) {
          errors.push(`${path}: positional arity (${sig.minPosArgs}..${sig.maxPosArgs}) inconsistent with params (${expMin}..${expMax})`)
        }
        const expReqKw = sig.params.filter(p => p.kind === "kwonly" && !p.hasDefault).map(p => p.name).sort(asciiCompare)
        const expAccepted = [...new Set(sig.params.filter(p => p.kind === "pos_or_kw" || p.kind === "kwonly").map(p => p.name))].sort(asciiCompare)
        if (Array.isArray(sig.requiredKwOnlyArgs) && JSON.stringify([...sig.requiredKwOnlyArgs].sort(asciiCompare)) !== JSON.stringify(expReqKw)) {
          errors.push(`${path}.requiredKwOnlyArgs: inconsistent with params`)
        }
        if (Array.isArray(sig.acceptedArgs) && JSON.stringify([...sig.acceptedArgs].sort(asciiCompare)) !== JSON.stringify(expAccepted)) {
          errors.push(`${path}.acceptedArgs: inconsistent with params`)
        }
      }
    }
  }

  for (const modName of Object.keys(surface.python)) {
    const exportsMap = surface.python[modName]
    if (!isPlainObject(exportsMap)) {
      errors.push(`${label}.python["${modName}"]: expected module export map object`)
      continue
    }
    for (const symName of Object.keys(exportsMap)) {
      const rec = exportsMap[symName]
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
        if (VALID_PY_EXEC_MODES.has(rec.execMode)) {
          const expectsAsyncKind = rec.execMode === "async" || rec.execMode === "async_generator"
          if ((rec.kind === "async_function") !== expectsAsyncKind) {
            errors.push(`${path}.execMode: "${rec.execMode}" inconsistent with kind "${rec.kind}"`)
          }
        }
      } else if (rec.kind === "class") {
        if (!isPlainObject(rec.methods)) {
          errors.push(`${path}.methods: expected object`)
        } else {
          for (const mName of Object.keys(rec.methods)) validatePySig(`${path}.methods.${mName}`, rec.methods[mName])
        }
        if (Object.hasOwn(rec, "constructor")) validatePySig(`${path}.constructor`, rec.constructor)
        if (Object.hasOwn(rec, "fields")) {
          if (!isPlainObject(rec.fields)) {
            errors.push(`${path}.fields: expected object`)
          } else {
            for (const fName of Object.keys(rec.fields)) {
              const fDesc = rec.fields[fName]
              if (!isPlainObject(fDesc) || typeof fDesc.optional !== "boolean") {
                errors.push(`${path}.fields.${fName}: expected { optional: boolean }`)
              }
            }
          }
        }
        if (Object.hasOwn(rec, "properties")) {
          if (!isPlainObject(rec.properties)) {
            errors.push(`${path}.properties: expected property map object`)
          } else {
            for (const pName of Object.keys(rec.properties)) {
              const pDesc = rec.properties[pName]
              if (!isPlainObject(pDesc) || !VALID_PY_EXEC_MODES.has(pDesc.execMode)) {
                errors.push(`${path}.properties.${pName}: expected { execMode: "sync"|"async"|"generator"|"async_generator" }`)
              } else if (Object.hasOwn(pDesc, "invalidGetter") && typeof pDesc.invalidGetter !== "boolean") {
                errors.push(`${path}.properties.${pName}.invalidGetter: expected boolean`)
              }
            }
          }
        }
      } else if (rec.kind === "variable") {
        if (Object.hasOwn(rec, "members") && (!Array.isArray(rec.members) || !rec.members.every(m => typeof m === "string"))) {
          errors.push(`${path}.members: expected string[]`)
        }
        if (Object.hasOwn(rec, "unionMembers") && (!Array.isArray(rec.unionMembers) || !rec.unionMembers.every(m => typeof m === "string"))) {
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

function unwrapPromiseWrapper(typeStr) {
  const s = stripOuterParens(typeStr)
  for (const wrapper of ["Promise", "PromiseLike"]) {
    const prefix = `${wrapper}<`
    if (!s.startsWith(prefix) || !s.endsWith(">")) continue
    let depth = 0
    let quote = null
    let wrapsAll = true
    for (let i = wrapper.length; i < s.length; i++) {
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
      if (ch === "<" || ch === "(" || ch === "[" || ch === "{") depth++
      else if (ch === ">" || ch === ")" || ch === "]" || ch === "}") {
        depth--
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false
          break
        }
      }
    }
    if (wrapsAll && depth === 0) {
      return { wrapper, inner: s.slice(prefix.length, -1).trim() }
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

function isLiteralToken(token) {
  const t = stripOuterParens(token)
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return true
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return true
  if (/^-?\d+n$/.test(t)) return true
  if (t === "true" || t === "false" || t === "null" || t === "undefined") return true
  return false
}

function isPrimitiveLiteralOf(literalStr, primitiveName) {
  const lit = stripOuterParens(literalStr)
  const prim = stripOuterParens(primitiveName)
  if (((lit.startsWith('"') && lit.endsWith('"')) || (lit.startsWith("'") && lit.endsWith("'"))) && prim === "string") {
    return true
  }
  if (/^-?\d+(?:\.\d+)?$/.test(lit) && prim === "number") return true
  if (/^-?\d+n$/.test(lit) && prim === "bigint") return true
  if ((lit === "true" || lit === "false") && prim === "boolean") return true
  return false
}

function substituteTypeParamNames(typeStr, renameMap) {
  if (!typeStr || renameMap.size === 0) return typeStr
  let out = typeStr
  for (const [from, to] of renameMap.entries()) {
    if (from === to) continue
    out = out.replace(new RegExp(`\\b${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g"), to)
  }
  return out
}

function isTsParamTypeCompatible(baseType, currType) {
  const b = stripOuterParens(baseType)
  const c = stripOuterParens(currType)
  if (b === c) return true
  if (c === "any" || c === "unknown") return true
  if (b === "never") return true
  if (c === `readonly ${b}`) return true
  if (isPrimitiveLiteralOf(b, c)) return true

  const baseParts = splitTopLevelUnion(b)
  const currParts = splitTopLevelUnion(c)
  if (baseParts.length > 1 || currParts.length > 1) {
    return baseParts.every(bp => currParts.some(cp => isTsParamTypeCompatible(bp, cp)))
  }

  const baseProm = unwrapPromiseWrapper(b)
  const currProm = unwrapPromiseWrapper(c)
  if (baseProm && currProm) {
    if (baseProm.wrapper === "PromiseLike" && currProm.wrapper === "Promise") return false
    return isTsParamTypeCompatible(baseProm.inner, currProm.inner)
  }

  return false
}

function isTsReturnTypeCompatible(baseType, currType) {
  const b = stripOuterParens(baseType)
  const c = stripOuterParens(currType)
  if (b === c) return true
  if (b === "any" || b === "unknown" || b === "void") return true
  if (c === "never") return true
  if (b === `readonly ${c}`) return true
  if (isPrimitiveLiteralOf(c, b)) return true

  const baseParts = splitTopLevelUnion(b)
  const currParts = splitTopLevelUnion(c)
  if (baseParts.length > 1 || currParts.length > 1) {
    return currParts.every(cp => baseParts.some(bp => isTsReturnTypeCompatible(bp, cp)))
  }

  const baseProm = unwrapPromiseWrapper(b)
  const currProm = unwrapPromiseWrapper(c)
  if (baseProm && currProm) {
    if (baseProm.wrapper === "Promise" && currProm.wrapper === "PromiseLike") return false
    return isTsReturnTypeCompatible(baseProm.inner, currProm.inner)
  }

  return false
}

function isInterfacePropertyTypeCompatible(baseType, currType, baseOptional, currOptional) {
  const b = stripOuterParens(baseType)
  const c = stripOuterParens(currType)
  if (b === c) return true

  const baseParts = splitTopLevelUnion(b)
  const currParts = splitTopLevelUnion(c)

  if (currOptional && currParts.includes("undefined")) {
    const currWithoutUndef = currParts.filter(p => p !== "undefined")
    const baseWithoutUndef = baseParts.filter(p => p !== "undefined")
    if (
      baseWithoutUndef.length === currWithoutUndef.length
      && baseWithoutUndef.every((p, idx) => p === currWithoutUndef[idx])
    ) {
      return true
    }
  }

  const baseNonUndef = baseParts.filter(p => p !== "undefined")
  const currNonUndef = currParts.filter(p => p !== "undefined")
  if (
    baseNonUndef.length > 0
    && baseNonUndef.every(isLiteralToken)
    && currNonUndef.every(isLiteralToken)
    && baseNonUndef.every(bp => currNonUndef.includes(bp))
    && (!baseParts.includes("undefined") || currParts.includes("undefined") || (baseOptional && currOptional))
  ) {
    return true
  }

  return false
}

function checkTypeParamsCompatibility(baseTps = [], currTps = []) {
  const baseMin = baseTps.filter(tp => tp.default === null).length
  const currMin = currTps.filter(tp => tp.default === null).length
  if (currMin > baseMin) {
    return { ok: false, reason: `required type parameters increased from ${baseMin} to ${currMin}`, renameMap: new Map() }
  }
  if (currTps.length < baseTps.length) {
    return { ok: false, reason: `type parameter count decreased from ${baseTps.length} to ${currTps.length}`, renameMap: new Map() }
  }

  const renameMap = new Map()
  for (let i = 0; i < baseTps.length; i++) {
    if (currTps[i].name !== baseTps[i].name) {
      renameMap.set(currTps[i].name, baseTps[i].name)
    }
  }

  for (let i = 0; i < baseTps.length; i++) {
    const baseC = baseTps[i].constraint ?? "unknown"
    const currC = substituteTypeParamNames(currTps[i].constraint ?? "unknown", renameMap)
    if (!isTsParamTypeCompatible(baseC, currC)) {
      return {
        ok: false,
        reason: `type parameter ${baseTps[i].name} constraint narrowed from "${baseC}" to "${currC}"`,
        renameMap,
      }
    }
  }

  return { ok: true, reason: null, renameMap }
}

function isTsParamsCompatible(baseSig, currSig, renameMap) {
  const baseParams = baseSig.params
  const currParams = currSig.params.map(p => ({ ...p, type: substituteTypeParamNames(p.type, renameMap) }))

  const baseRestIdx = baseParams.findIndex(p => p.rest)
  const currRestIdx = currParams.findIndex(p => p.rest)
  const basePrefix = baseRestIdx === -1 ? baseParams : baseParams.slice(0, baseRestIdx)
  const currPrefix = currRestIdx === -1 ? currParams : currParams.slice(0, currRestIdx)
  const baseRest = baseRestIdx === -1 ? null : baseParams[baseRestIdx]
  const currRest = currRestIdx === -1 ? null : currParams[currRestIdx]
  const baseSuffix = baseRestIdx === -1 ? [] : baseParams.slice(baseRestIdx + 1)
  const currSuffix = currRestIdx === -1 ? [] : currParams.slice(currRestIdx + 1)

  const paramTypeFor = p => (p.optional ? `${p.type} | undefined` : p.type)

  if (!baseRest) {
    if (!currRest) {
      for (let i = 0; i < basePrefix.length; i++) {
        if (i >= currPrefix.length) return false
        if (!isTsParamTypeCompatible(basePrefix[i].type, paramTypeFor(currPrefix[i]))) return false
      }
      return true
    }

    const currRestElem = unwrapArrayElementType(currRest.type)
    for (let k = baseSig.minArgs; k <= basePrefix.length; k++) {
      if (k < currSig.minArgs) return false
      for (let j = 0; j < k; j++) {
        let currSlotType
        if (j >= k - currSuffix.length) {
          currSlotType = paramTypeFor(currSuffix[j - (k - currSuffix.length)])
        } else if (j < currPrefix.length) {
          currSlotType = paramTypeFor(currPrefix[j])
        } else {
          currSlotType = currRestElem
        }
        if (!isTsParamTypeCompatible(basePrefix[j].type, currSlotType)) return false
      }
    }
    return true
  }

  if (!currRest) return false
  const baseRestElem = unwrapArrayElementType(baseRest.type)
  const currRestElem = unwrapArrayElementType(currRest.type)

  for (let i = 0; i < basePrefix.length; i++) {
    const currSlotType = i < currPrefix.length ? paramTypeFor(currPrefix[i]) : currRestElem
    if (!isTsParamTypeCompatible(basePrefix[i].type, currSlotType)) return false
  }
  for (let i = basePrefix.length; i < currPrefix.length; i++) {
    if (!isTsParamTypeCompatible(baseRestElem, paramTypeFor(currPrefix[i]))) return false
  }

  if (!isTsParamTypeCompatible(baseRestElem, currRestElem)) return false

  for (let offset = 1; offset <= baseSuffix.length; offset++) {
    const baseTail = baseSuffix[baseSuffix.length - offset]
    const currSlotType = offset <= currSuffix.length
      ? paramTypeFor(currSuffix[currSuffix.length - offset])
      : currRestElem
    if (!isTsParamTypeCompatible(baseTail.type, currSlotType)) return false
  }
  for (let offset = baseSuffix.length + 1; offset <= currSuffix.length; offset++) {
    const currExtraTail = currSuffix[currSuffix.length - offset]
    if (!isTsParamTypeCompatible(baseRestElem, paramTypeFor(currExtraTail))) return false
  }

  return true
}

function isTsSignatureCompatible(baseSig, currSig, checkReturn = true) {
  if (checkReturn && baseSig.asyncMode !== currSig.asyncMode) return false
  if (currSig.minArgs > baseSig.minArgs) return false
  if (currSig.maxArgs !== null) {
    if (baseSig.maxArgs === null) return false
    if (currSig.maxArgs < baseSig.maxArgs) return false
  }
  const tpCheck = checkTypeParamsCompatibility(baseSig.typeParams ?? [], currSig.typeParams ?? [])
  if (!tpCheck.ok) return false
  if (!isTsParamsCompatible(baseSig, currSig, tpCheck.renameMap)) return false
  if (checkReturn) {
    const currRet = substituteTypeParamNames(currSig.returnType, tpCheck.renameMap)
    if (!isTsReturnTypeCompatible(baseSig.returnType, currRet)) return false
  }
  return true
}

function formatTsSig(sig, includeReturn = true) {
  const tpStr = (sig.typeParams ?? []).length > 0
    ? `<${sig.typeParams.map(tp => `${tp.name}${tp.constraint ? ` extends ${tp.constraint}` : ""}`).join(", ")}>`
    : ""
  const paramsStr = sig.params.map(p => `${p.rest ? "..." : ""}${p.type}${p.optional ? "?" : ""}`).join(", ")
  if (!includeReturn) return `${tpStr}(${paramsStr})`
  return `${sig.asyncMode}${tpStr}(${paramsStr}) => ${sig.returnType}`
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
  const { rejectNewRequired = false, covariantValue = false, renameMap = new Map() } = options

  for (const name of Object.keys(baseProps).sort(asciiCompare)) {
    if (!Object.hasOwn(currProps, name)) {
      breaking.push(`${label}.${name}: property removed`)
      continue
    }
    const baseProp = baseProps[name]
    const currProp = currProps[name]
    if (baseProp.optional === true && currProp.optional === false) {
      breaking.push(`${label}.${name}: changed from optional to required`)
    } else if (baseProp.optional === false && currProp.optional === true) {
      breaking.push(`${label}.${name}: changed from required to optional`)
    }
    if (baseProp.readonly === false && currProp.readonly === true) {
      breaking.push(`${label}.${name}: changed from writable to readonly`)
    } else if (baseProp.readonly === true && currProp.readonly === false) {
      additive.push(`${label}.${name}: relaxed from readonly to writable`)
    }

    const baseSigs = getOwn(baseProp, "signatures")
    const currSigs = getOwn(currProp, "signatures")
    if (Array.isArray(baseSigs) && baseSigs.length > 0) {
      compareTsSignatureSets(`${label}.${name}`, baseSigs, currSigs ?? [], breaking, additive, true)
    } else {
      if (Array.isArray(currSigs) && currSigs.length > 0) {
        additive.push(`${label}.${name}: added call signature`)
      }
      const currType = substituteTypeParamNames(currProp.type, renameMap)
      const typeOk = covariantValue
        ? isTsReturnTypeCompatible(baseProp.type, currType)
        : isInterfacePropertyTypeCompatible(baseProp.type, currType, baseProp.optional, currProp.optional)
      if (!typeOk) {
        breaking.push(`${label}.${name}: property type changed incompatibly from "${baseProp.type}" to "${currProp.type}"`)
      } else if (stripOuterParens(baseProp.type) !== stripOuterParens(currType)) {
        additive.push(`${label}.${name}: property type updated compatibly from "${baseProp.type}" to "${currProp.type}"`)
      }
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
  for (const c of currSet) {
    if (isPrimitiveLiteralOf(member, c)) return true
  }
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
    breaking.push(`${label}: runtime value export removed (changed to type-only or ambient export)`)
  } else if (baseSym.hasValue === false && currSym.hasValue === true) {
    additive.push(`${label}: added runtime value export`)
  }

  if (baseSym.kind !== currSym.kind) {
    breaking.push(`${label}: kind changed from "${baseSym.kind}" to "${currSym.kind}"`)
    return
  }

  const tpCheck = checkTypeParamsCompatibility(baseSym.typeParams ?? [], currSym.typeParams ?? [])
  if (!tpCheck.ok) {
    breaking.push(`${label}: ${tpCheck.reason}`)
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
      compareTsPropertyMaps(label, baseSym.methods ?? {}, currSym.methods ?? {}, breaking, additive, { rejectNewRequired: false, covariantValue: true, renameMap: tpCheck.renameMap })
      compareTsPropertyMaps(label, baseSym.properties ?? {}, currSym.properties ?? {}, breaking, additive, { rejectNewRequired: false, covariantValue: true, renameMap: tpCheck.renameMap })
      compareTsPropertyMaps(`${label}.static`, baseSym.staticMethods ?? {}, currSym.staticMethods ?? {}, breaking, additive, { rejectNewRequired: false, covariantValue: true, renameMap: tpCheck.renameMap })
      compareTsPropertyMaps(`${label}.static`, baseSym.staticProperties ?? {}, currSym.staticProperties ?? {}, breaking, additive, { rejectNewRequired: false, covariantValue: true, renameMap: tpCheck.renameMap })
      return

    case "interface":
      compareTsPropertyMaps(label, baseSym.properties ?? {}, currSym.properties ?? {}, breaking, additive, { rejectNewRequired: true, covariantValue: false, renameMap: tpCheck.renameMap })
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
      if (Array.isArray(baseSym.extraMembers) || Array.isArray(currSym.extraMembers)) {
        compareMembersList(label, baseSym.extraMembers ?? [], currSym.extraMembers ?? [], breaking, additive)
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
            { rejectNewRequired: true, covariantValue: false, renameMap: tpCheck.renameMap },
          )
        }
      }
      const baseHasProps = Object.hasOwn(baseSym, "properties")
      const currHasProps = Object.hasOwn(currSym, "properties")
      if (baseHasProps || currHasProps) {
        if (baseHasProps && !currHasProps) {
          breaking.push(`${label}: object properties removed`)
        } else {
          compareTsPropertyMaps(
            label,
            baseSym.properties ?? {},
            currSym.properties ?? {},
            breaking,
            additive,
            { rejectNewRequired: true, covariantValue: false, renameMap: tpCheck.renameMap },
          )
        }
      }
      if (Array.isArray(baseSym.signatures) && baseSym.signatures.length > 0) {
        compareTsSignatureSets(label, baseSym.signatures, currSym.signatures ?? [], breaking, additive, true)
      }
      if (baseSym.type && !baseUnion && !baseHasProps && !baseSym.signatures?.length) {
        const currType = currSym.type ? substituteTypeParamNames(currSym.type, tpCheck.renameMap) : null
        if (currType && stripOuterParens(baseSym.type) !== stripOuterParens(currType)) {
          if (!isInterfacePropertyTypeCompatible(baseSym.type, currType, false, false)) {
            breaking.push(`${label}: aliased type changed from "${baseSym.type}" to "${currSym.type}"`)
          }
        }
      }
      return
    }

    case "variable":
      if (Object.hasOwn(baseSym, "properties")) {
        if (!Object.hasOwn(currSym, "properties")) {
          breaking.push(`${label}: object properties removed`)
        } else {
          compareTsPropertyMaps(label, baseSym.properties, currSym.properties, breaking, additive, { rejectNewRequired: false, covariantValue: true })
        }
      } else if (Object.hasOwn(currSym, "properties")) {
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
      if (baseSym.type && currSym.type && !isTsReturnTypeCompatible(baseSym.type, currSym.type)) {
        breaking.push(`${label}: variable type changed incompatibly from "${baseSym.type}" to "${currSym.type}"`)
      }
      return

    case "namespace": {
      if (baseSym.cycle === true || currSym.cycle === true) {
        if (baseSym.cycle !== currSym.cycle) {
          breaking.push(`${label}: namespace cycle structure changed`)
        }
        return
      }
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
  if (!baseSig.missingReceiver && currSig.missingReceiver) {
    breaking.push(`${label}: bound method is missing required receiver parameter (self/cls)`)
  }
  if (baseSig.execMode !== currSig.execMode) {
    breaking.push(
      `${label}: execution mode changed from "${baseSig.execMode}" to "${currSig.execMode}"`,
    )
  } else if (Boolean(baseSig.isAsync) !== Boolean(currSig.isAsync)) {
    breaking.push(
      `${label}: async mismatch (baseline isAsync=${Boolean(baseSig.isAsync)}, current isAsync=${Boolean(currSig.isAsync)})`,
    )
  }

  const basePos = baseSig.params.filter(p => p.kind === "posonly" || p.kind === "pos_or_kw")
  const currPos = currSig.params.filter(p => p.kind === "posonly" || p.kind === "pos_or_kw")
  const baseKwOnly = baseSig.params.filter(p => p.kind === "kwonly")
  const currKwOnly = currSig.params.filter(p => p.kind === "kwonly")
  const baseReqKwNames = new Set(baseKwOnly.filter(p => !p.hasDefault).map(p => p.name))
  const currKwByName = new Map(
    currSig.params.filter(p => p.kind === "pos_or_kw" || p.kind === "kwonly").map(p => [p.name, p]),
  )

  if (baseSig.hasVarArgs && !currSig.hasVarArgs) {
    breaking.push(`${label}: removed *args (maxPosArgs narrowed from unbounded to ${currSig.maxPosArgs})`)
  } else if (!baseSig.hasVarArgs && !currSig.hasVarArgs && currPos.length < basePos.length) {
    breaking.push(`${label}: maxPosArgs decreased from ${basePos.length} to ${currPos.length}`)
  } else if (!baseSig.hasVarArgs && (currSig.hasVarArgs || currPos.length > basePos.length)) {
    const nextMax = currSig.hasVarArgs ? "unbounded" : String(currPos.length)
    additive.push(`${label}: maxPosArgs expanded from ${basePos.length} to ${nextMax}`)
  }

  for (let i = 0; i < basePos.length; i++) {
    const bp = basePos[i]
    if (i < currPos.length) {
      const cp = currPos[i]
      if (bp.hasDefault && !cp.hasDefault) {
        breaking.push(`${label}: positional parameter "${bp.name}" at index ${i} changed from optional to required`)
      } else if (!bp.hasDefault && cp.hasDefault) {
        additive.push(`${label}: positional parameter "${bp.name}" at index ${i} became optional`)
      }
      if (bp.kind === "pos_or_kw") {
        if (cp.kind === "posonly") {
          breaking.push(`${label}: parameter "${bp.name}" changed from positional-or-keyword to positional-only`)
        } else if (cp.name !== bp.name) {
          breaking.push(`${label}: positional-or-keyword parameter at index ${i} changed from "${bp.name}" to "${cp.name}"`)
        }
      } else if (bp.kind === "posonly" && cp.kind === "pos_or_kw") {
        if (baseSig.hasKwargs) {
          breaking.push(`${label}: positional-only parameter "${bp.name}" changed to positional-or-keyword while **kwargs was accepted`)
        } else {
          additive.push(`${label}: parameter "${cp.name}" at index ${i} relaxed from positional-only to positional-or-keyword`)
        }
      }
    } else if (currSig.hasVarArgs && bp.kind === "pos_or_kw" && !currSig.hasKwargs && !currKwByName.has(bp.name)) {
      breaking.push(`${label}: parameter "${bp.name}" is no longer accepted by keyword`)
    }
  }

  for (let i = basePos.length; i < currPos.length; i++) {
    const cp = currPos[i]
    if (!cp.hasDefault) {
      const promotedReqKw = cp.kind === "pos_or_kw" && baseReqKwNames.has(cp.name) && !baseSig.hasVarArgs
      if (!promotedReqKw) {
        breaking.push(`${label}: added required positional parameter "${cp.name}" at index ${i}`)
      } else {
        additive.push(`${label}: required keyword-only parameter "${cp.name}" relaxed to positional-or-keyword`)
      }
    } else if (baseSig.hasVarArgs && cp.kind === "pos_or_kw") {
      breaking.push(`${label}: added positional-or-keyword parameter "${cp.name}" before *args`)
    } else {
      additive.push(`${label}: added optional positional parameter "${cp.name}"`)
    }
  }

  for (const bp of baseKwOnly) {
    const match = currKwByName.get(bp.name)
    if (match) {
      if (baseSig.hasVarArgs && match.kind === "pos_or_kw") {
        breaking.push(`${label}: keyword-only parameter "${bp.name}" moved before *args (breaks positional+keyword calls)`)
      }
      if (bp.hasDefault && !match.hasDefault) {
        breaking.push(`${label}: keyword-only parameter "${bp.name}" changed from optional to required`)
      } else if (!bp.hasDefault && match.hasDefault) {
        additive.push(`${label}: required keyword-only parameter "${bp.name}" became optional`)
      }
    } else if (!currSig.hasKwargs) {
      breaking.push(`${label}: removed keyword-only parameter "${bp.name}" without **kwargs`)
    }
  }

  for (const cp of currKwOnly) {
    if (!cp.hasDefault && !baseReqKwNames.has(cp.name)) {
      breaking.push(`${label}: added required keyword-only argument "${cp.name}"`)
    } else if (cp.hasDefault && !baseKwOnly.some(bp => bp.name === cp.name) && !basePos.some(bp => bp.name === cp.name)) {
      additive.push(`${label}: added optional keyword-only argument "${cp.name}"`)
    }
  }

  if (baseSig.hasKwargs && !currSig.hasKwargs) {
    breaking.push(`${label}: removed **kwargs`)
  } else if (!baseSig.hasKwargs && currSig.hasKwargs) {
    additive.push(`${label}: added **kwargs`)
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
    const baseCtor = getOwn(baseSym, "constructor")
    const currCtor = getOwn(currSym, "constructor")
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

    const isTypedDict = Boolean(baseSym.isTypedDict || currSym.isTypedDict)
    const rejectNewRequired = Boolean(isTypedDict || baseSym.isDataclass || currSym.isDataclass)
    const baseFields = baseSym.fields ?? {}
    const currFields = currSym.fields ?? {}
    for (const name of Object.keys(baseFields).sort(asciiCompare)) {
      if (!Object.hasOwn(currFields, name)) {
        breaking.push(`${label}.${name}: field removed`)
      } else if (baseFields[name].optional === true && currFields[name].optional === false) {
        breaking.push(`${label}.${name}: field changed from optional to required`)
      } else if (isTypedDict && baseFields[name].optional === false && currFields[name].optional === true) {
        breaking.push(`${label}.${name}: TypedDict field changed from required to optional`)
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

    const baseProps = baseSym.properties ?? {}
    const currProps = currSym.properties ?? {}
    for (const prop of Object.keys(baseProps).sort(asciiCompare)) {
      if (!Object.hasOwn(currProps, prop)) {
        breaking.push(`${label}.${prop}: property removed`)
      } else {
        if (baseProps[prop].execMode !== currProps[prop].execMode) {
          breaking.push(
            `${label}.${prop}: property getter execution mode changed from "${baseProps[prop].execMode}" to "${currProps[prop].execMode}"`,
          )
        }
        if (!baseProps[prop].invalidGetter && currProps[prop].invalidGetter) {
          breaking.push(
            `${label}.${prop}: property getter is no longer callable via attribute access (missing self or requires extra arguments)`,
          )
        }
      }
    }
    for (const prop of Object.keys(currProps).sort(asciiCompare)) {
      if (!Object.hasOwn(baseProps, prop)) {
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
  const baseConds = baseline.typescriptConditions ?? {}
  const currConds = current.typescriptConditions ?? {}

  for (const subpath of Object.keys(baseTs).sort(asciiCompare)) {
    if (!Object.hasOwn(currTs, subpath)) {
      breaking.push(`TS ${subpath}: export subpath removed`)
      continue
    }
    if (Object.hasOwn(baseConds, subpath)) {
      const bSet = new Set(baseConds[subpath])
      const cSet = new Set(currConds[subpath] ?? [])
      for (const cond of [...bSet].sort(asciiCompare)) {
        if (!cSet.has(cond)) {
          breaking.push(`TS ${subpath}: export condition "${cond}" removed`)
        }
      }
      for (const cond of [...cSet].sort(asciiCompare)) {
        if (!bSet.has(cond)) {
          additive.push(`TS ${subpath}: added export condition "${cond}"`)
        }
      }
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
