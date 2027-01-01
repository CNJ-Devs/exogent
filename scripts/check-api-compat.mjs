import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

const SCHEMA_VERSION = 1
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = resolve(SCRIPT_DIR, "..")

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

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === "object") {
    const out = {}
    for (const key of Object.keys(value).sort(asciiCompare)) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key])
    }
    return out
  }
  return value
}

function collectExportTargets(entry, out = []) {
  if (typeof entry === "string") {
    out.push({ condition: "default", target: entry })
    return out
  }
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const priority = ["types", "import", "default", "node", "require"]
    const keys = [
      ...priority.filter(k => Object.hasOwn(entry, k)),
      ...Object.keys(entry).filter(k => !priority.includes(k)).sort(asciiCompare),
    ]
    for (const key of keys) {
      const val = entry[key]
      if (typeof val === "string") out.push({ condition: key, target: val })
      else if (val && typeof val === "object") collectExportTargets(val, out)
    }
  }
  return out
}

function resolveExportSubpaths(repoRoot) {
  const pkgPath = join(repoRoot, "package.json")
  if (!existsSync(pkgPath)) {
    throw new Error(`Missing package.json at ${pkgPath}`)
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
  const exportsField = pkg.exports
  let exportsMap
  if (typeof exportsField === "string") {
    exportsMap = { ".": exportsField }
  } else if (exportsField && typeof exportsField === "object" && !Array.isArray(exportsField)) {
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

    let sourcePath = null
    let matchedTarget = null
    for (const { target } of targets) {
      if (target.endsWith(".json")) continue
      matchedTarget ??= target

      if (target.includes("*")) {
        throw new Error(`Unsupported wildcard TypeScript export subpath "${subpath}" -> "${target}"`)
      }

      let rel = null
      if (target.startsWith("./dist/")) {
        rel = target.slice("./dist/".length)
      } else if (target.startsWith("dist/")) {
        rel = target.slice("dist/".length)
      } else if (target.startsWith("./src/")) {
        rel = target.slice("./src/".length)
      } else if (target.startsWith("src/")) {
        rel = target.slice("src/".length)
      }

      if (!rel) continue

      const stripped = rel.replace(/(?:\.d\.mts|\.d\.cts|\.d\.ts|\.mjs|\.cjs|\.js|\.mts|\.cts|\.ts|\.tsx)$/, "")
      const candidates = rel.endsWith(".d.mts") || rel.endsWith(".mjs") || rel.endsWith(".mts")
        ? [join(repoRoot, "src", `${stripped}.mts`), join(repoRoot, "src", `${stripped}.ts`)]
        : rel.endsWith(".d.cts") || rel.endsWith(".cjs") || rel.endsWith(".cts")
          ? [join(repoRoot, "src", `${stripped}.cts`), join(repoRoot, "src", `${stripped}.ts`)]
          : [join(repoRoot, "src", `${stripped}.ts`), join(repoRoot, "src", `${stripped}.tsx`), join(repoRoot, "src", `${stripped}.mts`)]

      const hit = candidates.find(candidate => existsSync(candidate))
      if (hit) {
        sourcePath = resolve(hit)
        break
      }
    }

    if (!sourcePath) {
      throw new Error(
        `Export subpath "${subpath}" (target "${matchedTarget ?? String(entry)}") could not be resolved to a TypeScript source file under src/.`,
      )
    }

    resolved.push({ subpath, sourcePath })
  }

  return resolved
}

function loadTsProgram(repoRoot, entrySourcePaths) {
  const buildConfigPath = join(repoRoot, "tsconfig.build.json")
  const defaultConfigPath = join(repoRoot, "tsconfig.json")
  const configPath = existsSync(buildConfigPath)
    ? buildConfigPath
    : existsSync(defaultConfigPath)
      ? defaultConfigPath
      : null

  let fileNames = []
  let options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  }

  if (configPath) {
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
    fileNames = parsed.fileNames
    options = { ...parsed.options, noEmit: true, skipLibCheck: true }
  }

  const rootSet = new Set(fileNames.map(f => resolve(f)))
  for (const p of entrySourcePaths) rootSet.add(resolve(p))

  return ts.createProgram({
    rootNames: [...rootSet].sort(asciiCompare),
    options,
  })
}

function isAsyncReturnType(checker, type, seen = new Set()) {
  if (!type || seen.has(type)) return false
  seen.add(type)

  if (type.isUnion() || type.isIntersection()) {
    return type.types.some(constituent => isAsyncReturnType(checker, constituent, seen))
  }

  if (type.flags & ts.TypeFlags.TypeParameter) {
    const constraint = checker.getBaseConstraintOfType(type)
    return constraint ? isAsyncReturnType(checker, constraint, seen) : false
  }

  const symName = type.symbol?.getName() ?? type.aliasSymbol?.getName()
  if (symName === "Promise" || symName === "PromiseLike") {
    return true
  }

  const target = /** @type {any} */ (type).target
  if (target && target !== type && isAsyncReturnType(checker, target, seen)) {
    return true
  }

  if (type.isClassOrInterface()) {
    const bases = checker.getBaseTypes(type) ?? []
    if (bases.some(base => isAsyncReturnType(checker, base, seen))) {
      return true
    }
  }

  return false
}

function sanitizeTypeString(raw) {
  // Strip absolute import("...") prefixes if TypeScript synthesizes an out-of-scope module path.
  return raw.replace(/import\("[^"]+"\)\./g, "")
}

function extractCallSignature(checker, sig) {
  const params = sig.getParameters()
  let hasRest = false
  let minArgs = 0
  let nonRestCount = 0

  for (let i = 0; i < params.length; i++) {
    const param = params[i]
    const decl = param.valueDeclaration
    const isRest = Boolean(decl && ts.isParameter(decl) && decl.dotDotDotToken)
    if (isRest) {
      hasRest = true
      continue
    }
    nonRestCount++
    const isOptional = Boolean(param.flags & ts.SymbolFlags.Optional)
      || Boolean(decl && ts.isParameter(decl) && (decl.questionToken || decl.initializer))
    if (!isOptional) {
      minArgs = nonRestCount
    }
  }

  const returnType = sig.getReturnType()
  const isAsync = isAsyncReturnType(checker, returnType)
  const returnTypeStr = sanitizeTypeString(
    checker.typeToString(
      returnType,
      undefined,
      ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
    ),
  )

  return {
    minArgs,
    maxArgs: hasRest ? null : nonRestCount,
    isAsync,
    returnType: returnTypeStr,
  }
}

function sortAndDedupeSignatures(signatures) {
  const sorted = [...signatures].sort((a, b) => {
    if (a.isAsync !== b.isAsync) return a.isAsync ? 1 : -1
    if (a.minArgs !== b.minArgs) return a.minArgs - b.minArgs
    const aMax = a.maxArgs === null ? Number.POSITIVE_INFINITY : a.maxArgs
    const bMax = b.maxArgs === null ? Number.POSITIVE_INFINITY : b.maxArgs
    if (aMax !== bMax) return aMax - bMax
    return asciiCompare(a.returnType ?? "", b.returnType ?? "")
  })
  const deduped = []
  const seen = new Set()
  for (const sig of sorted) {
    const key = `${sig.isAsync}|${sig.minArgs}|${sig.maxArgs}|${sig.returnType ?? ""}`
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push(sig)
    }
  }
  return deduped
}

function extractCallSignaturesOfType(checker, type) {
  const nonNullable = checker.getNonNullableType(type)
  const sigs = checker.getSignaturesOfType(nonNullable, ts.SignatureKind.Call)
  if (sigs.length === 0) return []
  return sortAndDedupeSignatures(sigs.map(sig => extractCallSignature(checker, sig)))
}

function extractConstructSignaturesOfType(checker, type) {
  const sigs = checker.getSignaturesOfType(type, ts.SignatureKind.Construct)
  const mapped = sigs.map(sig => {
    const full = extractCallSignature(checker, sig)
    return { minArgs: full.minArgs, maxArgs: full.maxArgs }
  })
  mapped.sort((a, b) => {
    if (a.minArgs !== b.minArgs) return a.minArgs - b.minArgs
    const aMax = a.maxArgs === null ? Number.POSITIVE_INFINITY : a.maxArgs
    const bMax = b.maxArgs === null ? Number.POSITIVE_INFINITY : b.maxArgs
    return aMax - bMax
  })
  const deduped = []
  const seen = new Set()
  for (const sig of mapped) {
    const key = `${sig.minArgs}|${sig.maxArgs}`
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push(sig)
    }
  }
  return deduped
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
    const signatures = extractCallSignaturesOfType(checker, propType)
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
      const members = type.types.map(t => checker.typeToString(t)).sort(asciiCompare)
      return [...new Set(members)]
    }
    return null
  }
  if (isLiteralConstituent(type)) {
    return [checker.typeToString(type)]
  }
  return null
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
      tags.push(checker.typeToString(propType))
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

function getObjectLiteralPropertyName(nameNode) {
  if (!nameNode) return null
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text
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

    const name = getObjectLiteralPropertyName(prop.name)
    if (!name) continue

    const declaredProp = declaredType ? checker.getPropertyOfType(declaredType, name) : undefined
    let declaredSigs = []
    if (declaredProp) {
      const declAnchor = declaredProp.valueDeclaration ?? declaredProp.declarations?.[0] ?? anchorNode
      const declaredPropType = checker.getTypeOfSymbolAtLocation(declaredProp, declAnchor)
      declaredSigs = extractCallSignaturesOfType(checker, declaredPropType)
    }

    let implSigs = []
    if (ts.isMethodDeclaration(prop)) {
      const implSig = checker.getSignatureFromDeclaration(prop)
      if (implSig) implSigs = [extractCallSignature(checker, implSig)]
    } else if (ts.isPropertyAssignment(prop)) {
      const initType = checker.getTypeAtLocation(prop.initializer)
      implSigs = extractCallSignaturesOfType(checker, initType)
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      const initType = checker.getTypeAtLocation(prop.name)
      implSigs = extractCallSignaturesOfType(checker, initType)
    }

    let finalSigs = []
    if (declaredSigs.length > 0 && implSigs.length > 0) {
      // Preserve caller-visible parameter arity from the declared interface type (e.g. OneshotCliAdapter)
      // while reflecting the actual runtime async/sync return behavior of the implementation.
      const implIsAsync = implSigs.some(s => s.isAsync)
      const declIsAsync = declaredSigs.some(s => s.isAsync)
      finalSigs = implIsAsync === declIsAsync
        ? declaredSigs
        : declaredSigs.map(s => ({ ...s, isAsync: implIsAsync }))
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

function extractTsSymbol(program, checker, rawSym, sourceFile) {
  let sym = rawSym
  if (sym.flags & ts.SymbolFlags.Alias) {
    sym = checker.getAliasedSymbol(sym)
  }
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
    return { kind: "enum", members }
  }

  // 2. Class
  if (sym.flags & ts.SymbolFlags.Class) {
    const ctorType = checker.getTypeOfSymbolAtLocation(sym, anchorNode)
    const instanceType = checker.getDeclaredTypeOfSymbol(sym)
    const constructors = extractConstructSignaturesOfType(checker, ctorType)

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
      const signatures = extractCallSignaturesOfType(checker, propType)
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
      const signatures = extractCallSignaturesOfType(checker, propType)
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

    const record = { kind: "class", constructors, methods, properties }
    if (Object.keys(staticMethods).length > 0) record.staticMethods = staticMethods
    if (Object.keys(staticProperties).length > 0) record.staticProperties = staticProperties
    return record
  }

  // 3. Function declaration
  if (sym.flags & ts.SymbolFlags.Function) {
    const fnType = checker.getTypeOfSymbolAtLocation(sym, anchorNode)
    const signatures = extractCallSignaturesOfType(checker, fnType)
    return { kind: "function", signatures }
  }

  // 4. Namespace / Module value
  if (
    (sym.flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule))
    && !(sym.flags & (ts.SymbolFlags.Variable | ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias))
  ) {
    const members = {}
    const nsExports = checker.getExportsOfModule(sym)
    for (const child of [...nsExports].sort((a, b) => asciiCompare(a.getName(), b.getName()))) {
      members[child.getName()] = extractTsSymbol(program, checker, child, sourceFile)
    }
    return { kind: "namespace", members }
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
      return { kind: "variable", properties }
    }

    // Callable const export (e.g. `export const fn = (x: string) => ...`)
    const callSigs = extractCallSignaturesOfType(checker, varType)
    if (callSigs.length > 0) {
      const ownProps = extractObjectProperties(checker, varType, anchorNode, { excludeDefaultLibrary: true, program })
      if (Object.keys(ownProps).length === 0) {
        return { kind: "function", signatures: callSigs }
      }
      return { kind: "variable", signatures: callSigs, properties: ownProps }
    }

    // Literal tuple constant (e.g. `export const executionModes = ["oneshot", "session", "auto"] as const`)
    if (checker.isTupleType(varType)) {
      const typeArgs = checker.getTypeArguments(/** @type {ts.TypeReference} */ (varType))
      if (typeArgs.length > 0 && typeArgs.every(isLiteralConstituent)) {
        const members = [...new Set(typeArgs.map(t => checker.typeToString(t)))].sort(asciiCompare)
        return { kind: "variable", members }
      }
    }

    if (isPlainObjectType(checker, varType)) {
      const properties = extractObjectProperties(checker, varType, anchorNode, { excludeDefaultLibrary: true, program })
      if (Object.keys(properties).length > 0) {
        return { kind: "variable", properties }
      }
    }

    return {
      kind: "variable",
      type: sanitizeTypeString(
        checker.typeToString(varType, undefined, ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope),
      ),
    }
  }

  // 6. Interface
  if (sym.flags & ts.SymbolFlags.Interface) {
    const ifaceType = checker.getDeclaredTypeOfSymbol(sym)
    const properties = extractObjectProperties(checker, ifaceType, anchorNode)
    const callSigs = extractCallSignaturesOfType(checker, ifaceType)
    const record = { kind: "interface", properties }
    if (callSigs.length > 0) record.signatures = callSigs
    return record
  }

  // 7. Type Alias
  if (sym.flags & ts.SymbolFlags.TypeAlias) {
    const aliasType = checker.getDeclaredTypeOfSymbol(sym)

    const literalMembers = extractLiteralMembers(checker, aliasType)
    if (literalMembers) {
      return { kind: "type", members: literalMembers }
    }

    const discUnion = extractDiscriminatedUnion(checker, aliasType, anchorNode)
    if (discUnion) {
      return {
        kind: "type",
        discriminant: discUnion.discriminant,
        members: discUnion.members,
        variants: discUnion.variants,
      }
    }

    const callSigs = extractCallSignaturesOfType(checker, aliasType)
    if (callSigs.length > 0 && !aliasType.isUnion()) {
      return { kind: "type", signatures: callSigs }
    }

    if (!aliasType.isUnion() && isPlainObjectType(checker, aliasType)) {
      const properties = extractObjectProperties(checker, aliasType, anchorNode)
      if (Object.keys(properties).length > 0) {
        return { kind: "type", properties }
      }
    }

    return {
      kind: "type",
      type: sanitizeTypeString(
        checker.typeToString(aliasType, undefined, ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope),
      ),
    }
  }

  return { kind: "variable" }
}

/**
 * Extract the public TypeScript API surface across all ESM subpaths declared in package.json exports.
 * @param {string} repoRoot
 */
export function extractTsApiSurface(repoRoot = DEFAULT_REPO_ROOT) {
  const root = resolve(repoRoot)
  const subpaths = resolveExportSubpaths(root)
  if (subpaths.length === 0) return {}

  const program = loadTsProgram(root, subpaths.map(item => item.sourcePath))
  const checker = program.getTypeChecker()
  const surface = {}

  for (const { subpath, sourcePath } of subpaths) {
    const sourceFile = program.getSourceFile(sourcePath)
    if (!sourceFile) {
      throw new Error(`TypeScript program did not load source file for export subpath "${subpath}": ${sourcePath}`)
    }
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile)
    const exportsMap = {}
    if (moduleSymbol) {
      const exported = [...checker.getExportsOfModule(moduleSymbol)].sort((a, b) =>
        asciiCompare(a.getName(), b.getName()),
      )
      for (const rawSym of exported) {
        exportsMap[rawSym.getName()] = extractTsSymbol(program, checker, rawSym, sourceFile)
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
    min_pos = total_pos - num_defaults
    max_pos = None if node.args.vararg is not None else total_pos

    required_kwonly = []
    for arg, default in zip(node.args.kwonlyargs, node.args.kw_defaults):
        if default is None:
            required_kwonly.append(arg.arg)
    required_kwonly.sort()

    accepted = sorted(set([a.arg for a in regular] + [a.arg for a in node.args.kwonlyargs]))
    return {
        "isAsync": isinstance(node, ast.AsyncFunctionDef),
        "minPosArgs": min_pos,
        "maxPosArgs": max_pos,
        "requiredKwOnlyArgs": required_kwonly,
        "acceptedArgs": accepted,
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


def is_typed_dict_total_false(node):
    for kw in node.keywords:
        if kw.arg == "total" and isinstance(kw.value, ast.Constant) and kw.value.value is False:
            return True
    return False


def collect_class_fields(node, local_classes, seen=None):
    seen = seen or set()
    if node.name in seen:
        return {}
    seen.add(node.name)
    fields = {}
    # Include inherited fields from same-module bases (e.g. TypedDict helper bases like _Turn).
    for base in node.bases:
        if isinstance(base, ast.Name) and base.id in local_classes:
            fields.update(collect_class_fields(local_classes[base.id], local_classes, seen))

    typed_dict = is_typed_dict_class(node, local_classes)
    total_false = is_typed_dict_total_false(node)
    for stmt in node.body:
        if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
            name = stmt.target.id
            if name.startswith("_"):
                continue
            optional = total_false if typed_dict else (stmt.value is not None)
            fields[name] = {"optional": optional}
        elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if stmt.name.startswith("_"):
                continue
            if is_property_accessor(stmt.decorator_list) == "getter":
                fields[stmt.name] = {"optional": False}
    return fields


def extract_class_record(node, local_classes):
    methods = {}
    for stmt in node.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if stmt.name.startswith("_"):
                continue
            if is_property_accessor(stmt.decorator_list) is not None:
                continue
            methods[stmt.name] = extract_function_sig(stmt, is_method=True)

    fields = collect_class_fields(node, local_classes)
    record = {
        "kind": "class",
        "methods": {k: methods[k] for k in sorted(methods)},
    }
    if fields:
        record["fields"] = {k: fields[k] for k in sorted(fields)}
    return record


def parse_module_index(path, module_name):
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    all_names = None
    defs = {}
    local_classes = {}
    rel_imports = {}
    ext_imports = set()

    for node in tree.body:
        if isinstance(node, ast.FunctionDef):
            defs[node.name] = ("function", node)
        elif isinstance(node, ast.AsyncFunctionDef):
            defs[node.name] = ("async_function", node)
        elif isinstance(node, ast.ClassDef):
            defs[node.name] = ("class", node)
            local_classes[node.name] = node
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    if target.id == "__all__":
                        all_names = parse_all_strings(node.value, module_name)
                    else:
                        defs[target.id] = ("variable", node.value)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            if node.target.id == "__all__" and node.value is not None:
                all_names = parse_all_strings(node.value, module_name)
            else:
                defs[node.target.id] = ("variable", node.value)
        elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name) and node.target.id == "__all__":
            added = parse_all_strings(node.value, module_name)
            all_names = (all_names or []) + added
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
    # For a package __init__.py, level=1 stays in the package itself; for a submodule, level=1 goes up 1.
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
            record = {"kind": "variable"}
            if node is not None:
                members = extract_literal_members(node)
                if members:
                    record["members"] = members
            return record

        if sym_name in idx["rel_imports"]:
            level, target_mod, imported_name = idx["rel_imports"][sym_name]
            target_mod_name, target_path = resolve_relative_module(
                pkg_root, mod_name, idx["is_pkg"], level, target_mod
            )
            if target_mod_name and target_path:
                # Check if imported_name itself is a submodule (e.g. from . import process).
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

    # Discover public modules: __init__.py and non-underscore .py modules/packages under python/src/exogent/.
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
  const raw = execFileSync("python3", ["-c", PYTHON_AST_EXTRACTOR, root], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  })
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

function isTsSignatureCompatible(baseSig, currSig, checkAsync = true) {
  if (checkAsync && Boolean(baseSig.isAsync) !== Boolean(currSig.isAsync)) return false
  if (currSig.minArgs > baseSig.minArgs) return false
  if (currSig.maxArgs !== null) {
    if (baseSig.maxArgs === null) return false
    if (currSig.maxArgs < baseSig.maxArgs) return false
  }
  return true
}

function formatTsSig(sig, includeAsync = true) {
  const max = sig.maxArgs === null ? "∞" : String(sig.maxArgs)
  return includeAsync
    ? `${sig.isAsync ? "async" : "sync"}(${sig.minArgs}..${max})`
    : `(${sig.minArgs}..${max})`
}

function compareTsSignatureSets(label, baseSigs, currSigs, breaking, additive, checkAsync = true) {
  const baseList = Array.isArray(baseSigs) ? baseSigs : []
  const currList = Array.isArray(currSigs) ? currSigs : []

  for (const baseSig of baseList) {
    const matched = currList.some(currSig => isTsSignatureCompatible(baseSig, currSig, checkAsync))
    if (!matched) {
      const currDesc = currList.length > 0
        ? currList.map(s => formatTsSig(s, checkAsync)).join(" | ")
        : "none"
      breaking.push(`${label}: baseline signature ${formatTsSig(baseSig, checkAsync)} has no compatible current signature (current: ${currDesc})`)
    }
  }

  for (const currSig of currList) {
    const exactBase = baseList.some(
      baseSig =>
        (!checkAsync || Boolean(baseSig.isAsync) === Boolean(currSig.isAsync))
        && baseSig.minArgs === currSig.minArgs
        && baseSig.maxArgs === currSig.maxArgs,
    )
    if (!exactBase) {
      // Only report additive if it actually widened/added a signature (not already broken for all base sigs)
      const strictlyWiderOrNew = baseList.length === 0
        || baseList.some(baseSig => isTsSignatureCompatible(baseSig, currSig, checkAsync))
        || currList.length > baseList.length
      if (strictlyWiderOrNew) {
        additive.push(`${label}: added/widened signature ${formatTsSig(currSig, checkAsync)}`)
      }
    }
  }
}

function compareTsPropertyMaps(label, baseProps = {}, currProps = {}, breaking, additive) {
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
      const optNote = currProps[name].optional ? "optional property" : "property"
      additive.push(`${label}.${name}: added ${optNote}`)
    }
  }
}

function compareMembersList(label, baseMembers = [], currMembers = [], breaking, additive) {
  const baseSet = new Set(baseMembers)
  const currSet = new Set(currMembers)
  for (const member of [...baseSet].sort(asciiCompare)) {
    if (!currSet.has(member)) {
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
      compareTsPropertyMaps(label, baseSym.methods ?? {}, currSym.methods ?? {}, breaking, additive)
      compareTsPropertyMaps(label, baseSym.properties ?? {}, currSym.properties ?? {}, breaking, additive)
      compareTsPropertyMaps(`${label}.static`, baseSym.staticMethods ?? {}, currSym.staticMethods ?? {}, breaking, additive)
      compareTsPropertyMaps(`${label}.static`, baseSym.staticProperties ?? {}, currSym.staticProperties ?? {}, breaking, additive)
      return

    case "interface":
      compareTsPropertyMaps(label, baseSym.properties ?? {}, currSym.properties ?? {}, breaking, additive)
      if (Array.isArray(baseSym.signatures) && baseSym.signatures.length > 0) {
        compareTsSignatureSets(label, baseSym.signatures, currSym.signatures ?? [], breaking, additive, true)
      } else if (Array.isArray(currSym.signatures) && currSym.signatures.length > 0) {
        additive.push(`${label}: added call signature`)
      }
      return

    case "type":
      if (Array.isArray(baseSym.members)) {
        if (!Array.isArray(currSym.members)) {
          breaking.push(`${label}: union members removed or changed to non-union type`)
        } else {
          compareMembersList(label, baseSym.members, currSym.members, breaking, additive)
        }
      }
      if (baseSym.variants) {
        const currVariants = currSym.variants ?? {}
        for (const tag of Object.keys(baseSym.variants).sort(asciiCompare)) {
          if (!Object.hasOwn(currVariants, tag)) continue // Already reported via members list
          compareTsPropertyMaps(
            `${label}[${baseSym.discriminant ?? "variant"}=${tag}]`,
            baseSym.variants[tag].properties ?? {},
            currVariants[tag].properties ?? {},
            breaking,
            additive,
          )
        }
      }
      if (baseSym.properties) {
        if (!currSym.properties) {
          breaking.push(`${label}: object properties removed`)
        } else {
          compareTsPropertyMaps(label, baseSym.properties, currSym.properties, breaking, additive)
        }
      }
      if (Array.isArray(baseSym.signatures) && baseSym.signatures.length > 0) {
        compareTsSignatureSets(label, baseSym.signatures, currSym.signatures ?? [], breaking, additive, true)
      }
      return

    case "variable":
      if (baseSym.properties) {
        if (!currSym.properties) {
          breaking.push(`${label}: object properties removed`)
        } else {
          compareTsPropertyMaps(label, baseSym.properties, currSym.properties, breaking, additive)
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

  if (baseSig.maxPosArgs === null && currSig.maxPosArgs !== null) {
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
        additive.push(`${label}.${name}: added field`)
      }
    }
    return
  }

  if (baseSym.kind === "variable" && Array.isArray(baseSym.members)) {
    if (!Array.isArray(currSym.members)) {
      breaking.push(`${label}: literal members removed`)
    } else {
      compareMembersList(label, baseSym.members, currSym.members, breaking, additive)
    }
  }
}

/**
 * Compare a baseline public API surface against a current surface monotonically.
 * Purely additive changes pass (`ok: true`); any breaking change fails (`ok: false`).
 */
export function compareApiSurfaces(baseline, current) {
  const breaking = []
  const additive = []

  const baseTs = baseline?.typescript ?? {}
  const currTs = current?.typescript ?? {}
  for (const subpath of Object.keys(baseTs).sort(asciiCompare)) {
    if (!Object.hasOwn(currTs, subpath)) {
      breaking.push(`TS ${subpath}: export subpath removed`)
      continue
    }
    const baseExports = baseTs[subpath] ?? {}
    const currExports = currTs[subpath] ?? {}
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

  const basePy = baseline?.python ?? {}
  const currPy = current?.python ?? {}
  for (const modName of Object.keys(basePy).sort(asciiCompare)) {
    if (!Object.hasOwn(currPy, modName)) {
      breaking.push(`Python ${modName}: public module removed`)
      continue
    }
    const baseExports = basePy[modName] ?? {}
    const currExports = currPy[modName] ?? {}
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
      const baseline = JSON.parse(readFileSync(baselinePath, "utf8"))
      const comparison = compareApiSurfaces(baseline, current)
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

  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"))
  const comparison = compareApiSurfaces(baseline, current)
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
