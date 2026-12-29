import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import Ajv from "ajv/dist/2020.js"
import ts from "typescript"

const readJson = path => JSON.parse(readFileSync(path, "utf8"))
const pkg = readJson("package.json")
for (const group of ["dependencies", "optionalDependencies", "peerDependencies", "bundledDependencies", "bundleDependencies"]) {
  assert.deepEqual(Object.keys(pkg[group] ?? {}), [], `Review runtime dependencies in ${group}`)
}

// Keep host and OS access out of portable layers. Relative imports must stay inside their allowed layers.
const layers = {
  contracts: ["contracts"],
  core: ["contracts", "core"],
  process: ["contracts", "core", "process", "node:child_process", "node:fs", "node:path", "node:timers/promises"],
  testing: ["contracts", "core", "testing", "node:fs"],
}
const files = readdirSync("src", { recursive: true }).filter(path => /\.[cm]?[jt]sx?$/.test(path))
assert(files.length > 0)
for (const file of files) {
  const layer = file.split(sep)[0]
  const path = join("src", file)
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest)
  function checkImport(specifier) {
    assert(ts.isStringLiteral(specifier), `${path}: expected a static import specifier`)
    const name = specifier.text
    const target = name.startsWith(".")
      ? relative("src", resolve(dirname(path), name)).split(sep)[0]
      : name
    assert(layers[layer]?.includes(target) && (name.startsWith(".") || name.startsWith("node:")),
      `${path}: disallowed dependency ${name}`)
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) checkImport(node.moduleSpecifier)
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) checkImport(node.arguments[0])
    if (ts.isIdentifier(node)) {
      assert(!["console", "require"].includes(node.text), `${path}: disallowed library reference ${node.text}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

const fixtures = name => readJson(`fixtures/${name}.json`)
const schemas = {}
for (const file of readdirSync("schemas").filter(file => file.endsWith(".schema.json"))) {
  const name = file.replace(/\.schema\.json$/, "")
  const schema = readJson(`schemas/${file}`)
  const ajv = new Ajv({ strict: true, allErrors: true })
  const validate = ajv.compile(schema)
  const samples = name === "agent-event" ? fixtures("events") : [fixtures(name)]
  assert(samples.length > 0)
  for (const sample of samples) assert(validate(sample), `${file}: ${ajv.errorsText(validate.errors)}`)
  schemas[name] = schema
}
assert.deepEqual(Object.keys(schemas).sort(), ["agent-event", "session", "session-options", "turn"])
const events = schemas["agent-event"]
assert.deepEqual(new Set(fixtures("events").map(e => e.type)), new Set(events.oneOf.map(e => e.properties.type.const)))
assert.deepEqual(new Set(fixtures("cli-errors").map(e => e.code)), new Set(events.$defs.ExogentErrorCode.enum))
assert(fixtures("cli-outputs").some(sample => sample.input.exitCode === 0 && sample.expected !== "ok"))
process.stdout.write(`Checked ${files.length} source files and ${Object.keys(schemas).length} standalone schemas.\n`)
