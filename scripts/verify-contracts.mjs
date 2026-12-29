import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import Ajv from "ajv/dist/2020.js"
import ts from "typescript"

const readJson = path => JSON.parse(readFileSync(path, "utf8"))
// Keep portable contract/core layers free of host/OS and external package dependencies,
// while allowing upper runtime layers (e.g. process, adapters, session) to evolve without a closed directory list.
const portableLayers = {
  contracts: ["contracts"],
  core: ["contracts", "core"],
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
    if (Object.hasOwn(portableLayers, layer)) {
      assert(name.startsWith("."), `${path}: portable layer "${layer}" cannot import non-relative dependency ${name}`)
      const target = relative("src", resolve(dirname(path), name)).split(sep)[0]
      assert(portableLayers[layer].includes(target), `${path}: disallowed dependency ${name}`)
    }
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
