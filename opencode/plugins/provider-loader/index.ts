// provider-loader
//
// Loads LLM provider definitions from the `providers/` directory located at
// the OpenCode configuration root (e.g. ~/.config/opencode/providers/, or
// <repo>/opencode/providers/ here).
//
// Each JSONC file in that directory is a valid config fragment containing a
// `providers` object (ideally one file per provider). `{file:...}` and
// `{env:...}` references are substituted as in OpenCode config files, then
// each provider is registered via ctx.provider.transform. The directory is
// watched: any change is reloaded live (ctx.provider.reload()).

import { Model, Plugin, Provider } from "@opencode/plugin"
import { readdirSync, readFileSync, statSync, watch } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// --------------------------------------------------------------------------
// JSONC (comments + trailing commas)

function stripJsonc(text: string): string {
  let out = ""
  let i = 0
  const n = text.length
  let inStr = false
  let esc = false

  while (i < n) {
    const c = text[i]

    if (inStr) {
      out += c
      if (esc) esc = false
      else if (c === "\\") esc = true
      else if (c === '"') inStr = false
      i++
      continue
    }

    if (c === '"') {
      inStr = true
      out += c
      i++
      continue
    }

    // // and /* */ comments
    if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++
      continue
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2
      while (i + 1 < n && !(text[i] === "*" && text[i + 1] === "/")) i++
      i += 2
      continue
    }

    // trailing comma: a comma followed by (whitespace/comments) } or ]
    if (c === ",") {
      let j = i + 1
      for (;;) {
        while (j < n && /\s/.test(text[j])) j++
        if (text[j] === "/" && text[j + 1] === "/") {
          while (j < n && text[j] !== "\n") j++
          continue
        }
        if (text[j] === "/" && text[j + 1] === "*") {
          j += 2
          while (j + 1 < n && !(text[j] === "*" && text[j + 1] === "/")) j++
          j += 2
          continue
        }
        break
      }
      if (j < n && (text[j] === "}" || text[j] === "]")) {
        i++
        continue
      }
    }

    out += c
    i++
  }

  return out
}

function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text))
}

// --------------------------------------------------------------------------
// Substitution of {file:...} / {env:...} (OpenCode semantics)

type Log = (msg: string) => void

function substituteRefs(value: unknown, baseDir: string, log: Log): unknown {
  if (typeof value === "string") {
    let s = value.replace(/\{file:[^}]+\}/g, (ref) => {
      const raw = ref.slice(6, -1)
      const expanded = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw
      const target = resolve(baseDir, expanded)
      try {
        return readFileSync(target, "utf8").trim()
      } catch {
        log(`config file reference is missing or unreadable: ${ref} (${target})`)
        return ""
      }
    })
    s = s.replace(/\{env:([^}]+)\}/g, (_ref, name) => process.env[name] ?? "")
    return s
  }
  if (Array.isArray(value)) return value.map((v) => substituteRefs(v, baseDir, log))
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = substituteRefs(v, baseDir, log)
    }
    return out
  }
  return value
}

// --------------------------------------------------------------------------
// Loading provider files

interface ProviderDef {
  name?: string
  package?: string
  settings?: Record<string, unknown>
  compatibility?: Record<string, unknown>
  headers?: Record<string, unknown>
  body?: Record<string, unknown>
  models?: Record<string, Record<string, unknown>>
}

interface ProviderEntry {
  id: string
  def: ProviderDef
}

function findProvidersDir(): string | undefined {
  const pluginDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    // installed layout: <config>/plugins/provider-loader -> <config>/providers
    resolve(pluginDir, "..", "..", "providers"),
    // repo layout: opencode/plugins/provider-loader -> opencode/providers
    resolve(pluginDir, "..", "..", "..", "providers"),
    // last resort: XDG global config
    join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "providers"),
  ]
  for (const dir of candidates) {
    try {
      if (statSync(dir).isDirectory()) return dir
    } catch {
      // candidate missing
    }
  }
  return undefined
}

function loadProviders(dir: string, log: Log): ProviderEntry[] {
  const entries: ProviderEntry[] = []

  let files: string[]
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".json") || f.endsWith(".jsonc"))
      .sort()
  } catch (err) {
    log(`cannot read providers directory ${dir}: ${err}`)
    return entries
  }

  for (const file of files) {
    const path = join(dir, file)
    try {
      const parsed = parseJsonc(readFileSync(path, "utf8")) as Record<string, unknown> | null
      const providers = parsed?.providers
      if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
        log(`${file}: no "providers" object, skipping`)
        continue
      }
      for (const [id, def] of Object.entries(providers as Record<string, ProviderDef>)) {
        entries.push({
          id,
          def: substituteRefs(def, dirname(path), log) as ProviderDef,
        })
      }
    } catch (err) {
      log(`${file}: failed to load (${err}), skipping`)
    }
  }

  return entries
}

// --------------------------------------------------------------------------
// Registering providers

// Deep merge: objects are merged recursively (schema defaults are preserved),
// everything else is replaced by the value from the provider file. This
// approximates the schema decoding performed by the native config loader.
function deepMerge(base: unknown, override: unknown): unknown {
  if (
    base !== null &&
    typeof base === "object" &&
    !Array.isArray(base) &&
    override !== null &&
    typeof override === "object" &&
    !Array.isArray(override)
  ) {
    const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
    for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
      out[k] = k in out ? deepMerge(out[k], v) : v
    }
    return out
  }
  return override
}

function register(editor: { add(input: unknown): void }, entry: ProviderEntry, log: Log): void {
  const { id, def } = entry

  if (!def.package) {
    log(`${id}: missing "package", skipping`)
    return
  }

  const providerID = Provider.ID.make(id)

  const models = Object.entries(def.models ?? {}).map(([modelID, mdef]) => {
    const base = Model.Info.default(providerID, Model.ID.make(modelID)) as Record<string, unknown>
    const merged = deepMerge(base, { ...mdef, id: modelID, providerID }) as Record<string, unknown>
    merged.id = modelID
    merged.providerID = providerID
    return merged
  })

  const infoBase = Provider.Info.empty(providerID) as Record<string, unknown>
  const info = deepMerge(infoBase, {
    name: def.name ?? id,
    activation: "enabled",
    package: def.package,
    ...(def.settings !== undefined ? { settings: def.settings } : {}),
    ...(def.compatibility !== undefined ? { compatibility: def.compatibility } : {}),
    ...(def.headers !== undefined ? { headers: def.headers } : {}),
    ...(def.body !== undefined ? { body: def.body } : {}),
  }) as Record<string, unknown>
  info.id = providerID

  editor.add({ info, models })
}

// --------------------------------------------------------------------------
// Plugin

export default Plugin.define({
  id: "provider-loader",

  async setup(ctx) {
    const log: Log = (msg) => console.error(`provider-loader: ${msg}`)

    const dir = findProvidersDir()
    if (!dir) {
      log("providers directory not found, no provider loaded")
      return
    }

    const source = { entries: loadProviders(dir, log) }
    log(`loaded ${source.entries.length} provider(s) from ${dir}`)

    await ctx.provider.transform((editor) => {
      for (const entry of source.entries) register(editor, entry, log)
    })

    // Live reload when a file in the directory changes.
    let timer: ReturnType<typeof setTimeout> | undefined
    const reload = async () => {
      source.entries = loadProviders(dir, log)
      await ctx.provider.reload()
    }
    const watcher = watch(dir, { persistent: false }, () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        reload().catch((err) => log(`reload failed: ${err}`))
      }, 250)
    })

    return () => {
      clearTimeout(timer)
      watcher.close()
    }
  },
})
