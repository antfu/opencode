import type { AssistantMessage, Part, Provider, UserMessage } from "@opencode-ai/sdk/v2"
import { Locale } from "./locale"
import * as Model from "./model"

export type TranscriptOptions = {
  thinking: boolean
  toolDetails: boolean
  assistantMetadata: boolean
  providers?: Provider[]
  mode?: "native" | "web"
}

export type SessionInfo = {
  id: string
  title: string
  time: {
    created: number
    updated: number
  }
}

export type MessageWithParts = {
  info: UserMessage | AssistantMessage
  parts: Part[]
}

export function formatTranscript(
  session: SessionInfo,
  messages: MessageWithParts[],
  options: TranscriptOptions,
): string {
  const providers = Model.index(options.providers)
  let transcript = `# ${session.title}\n\n`
  transcript += `**Session ID:** ${session.id}\n`
  transcript += `**Created:** ${new Date(session.time.created).toLocaleString()}\n`
  transcript += `**Updated:** ${new Date(session.time.updated).toLocaleString()}\n\n`
  transcript += `---\n\n`

  for (const msg of messages) {
    const value = formatMessage(msg.info, msg.parts, options, providers)
    if (!value.trim()) continue
    transcript += value
    transcript += `---\n\n`
  }

  return transcript
}

export function formatMessage(
  msg: UserMessage | AssistantMessage,
  parts: Part[],
  options: TranscriptOptions,
  providers?: Provider[] | ReadonlyMap<string, Provider>,
): string {
  const visible = parts.filter((part, index) => isPartVisible(part, msg.role, options, index))
  if (!visible.length) return ""

  let result = ""

  if (msg.role === "user") {
    result += `## User\n\n`
  } else {
    result += formatAssistantHeader(msg, options.assistantMetadata, providers ?? options.providers)
  }

  for (const part of visible) {
    result += formatPart(part, options)
  }

  return result
}

export function formatAssistantHeader(
  msg: AssistantMessage,
  includeMetadata: boolean,
  providers?: Provider[] | ReadonlyMap<string, Provider>,
): string {
  if (!includeMetadata) {
    return `## Assistant\n\n`
  }

  const duration =
    msg.time.completed && msg.time.created ? ((msg.time.completed - msg.time.created) / 1000).toFixed(1) + "s" : ""

  const modelName = Model.name(providers, msg.providerID, msg.modelID)

  return `## Assistant (${Locale.titlecase(msg.agent)} · ${modelName}${duration ? ` · ${duration}` : ""})\n\n`
}

export function formatPart(part: Part, options: TranscriptOptions): string {
  if (part.type === "text" && !part.synthetic) {
    return `${part.text}\n\n`
  }

  if (part.type === "reasoning") {
    if (options.thinking) {
      return `_Thinking:_\n\n${part.text}\n\n`
    }
    return ""
  }

  if (part.type === "tool") {
    return formatTool(part, options)
  }

  return ""
}

export function isPartVisible(
  part: Part,
  role: UserMessage["role"] | AssistantMessage["role"],
  options: TranscriptOptions,
  index: number,
): boolean {
  if (part.type === "step-start") return options.mode !== "web" || (role === "assistant" && index === 0)
  if (part.type === "snapshot") return options.mode !== "web"
  if (part.type === "patch") return options.mode !== "web"
  if (part.type === "step-finish") return options.mode !== "web"

  if (part.type === "text") {
    if (part.synthetic) return false
    if (part.ignored) return false
    if (options.mode === "web" && !part.text) return false
    return true
  }

  if (part.type === "reasoning") {
    if (!options.thinking) return false
    if (options.mode === "web" && !part.text) return false
    return true
  }

  if (part.type === "tool") {
    if (options.mode === "web" && part.state.status === "pending") return false
    if (options.mode === "web" && part.state.status === "running") return false
    return true
  }

  if (part.type === "file") return true
  if (part.type === "compaction") return true
  return false
}

type ToolPart = Extract<Part, { type: "tool" }>

// Mirror the web share tool renderers (packages/web/src/components/share/part.tsx):
// each tool gets a title row with a web-equivalent name + target, and the detail
// body (previews, diffs, outputs) is gated by `toolDetails` — the markdown
// analogue of web's expand/collapse "show results" toggle.
function formatTool(part: ToolPart, options: TranscriptOptions): string {
  const { tool, state } = part
  const title = toolTitle(tool, state)

  // Error framing is consistent across tools, matching web's ContentError card.
  if (state.status === "error") {
    let result = `**${title}**\n`
    if (options.toolDetails && state.error) {
      result += `\n**Error:** ${formatErrorLine(state.error)}\n`
    }
    return result + `\n`
  }

  if (state.status !== "completed") {
    // Pending/running tools carry no stable output; web hides them entirely and
    // `isPartVisible` already filters them in web mode. Render just the title.
    return `**${title}**\n\n`
  }

  let result = `**${title}**\n`
  if (options.toolDetails) {
    result += formatToolDetails(tool, state)
  }
  return result + `\n`
}

function toolTitle(tool: string, state: ToolPart["state"]): string {
  const input = state.input
  switch (tool) {
    case "grep":
      return `Grep "${str(input.pattern)}"`
    case "glob":
      return `Glob "${str(input.pattern)}"`
    case "list":
      return `LS ${str(input.path)}`.trimEnd()
    case "read":
      return `Read ${str(input.filePath)}`.trimEnd()
    case "write":
      return `Write ${str(input.filePath)}`.trimEnd()
    case "edit":
      return `Edit ${str(input.filePath)}`.trimEnd()
    case "bash":
      return "Bash"
    case "webfetch":
      return `Fetch ${str(input.url)}`.trimEnd()
    case "task":
      return `Task ${str(input.description)}`.trimEnd()
    case "todowrite":
      return todoTitle(input)
    default:
      return tool
  }
}

function formatToolDetails(tool: string, state: Extract<ToolPart["state"], { status: "completed" }>): string {
  switch (tool) {
    case "todowrite":
      return formatTodos(state.input)
    case "bash": {
      let body = ""
      const command = str(state.input.command)
      if (command) body += `\n${fence("sh", command)}`
      const output = bashOutput(state)
      if (output) body += `\n${fence("", output)}`
      return body
    }
    case "edit": {
      const diff = str(getMeta(state, "diff"))
      if (diff) return `\n${fence("diff", diff)}`
      return ""
    }
    case "write": {
      const content = str(state.input.content)
      if (content) return `\n${fence(langFromPath(str(state.input.filePath)), content)}`
      return ""
    }
    case "read": {
      const preview = getMeta(state, "preview")
      if (typeof preview === "string" && preview) {
        return `\n${fence(langFromPath(str(state.input.filePath)), preview)}`
      }
      if (state.output) return `\n${fence("", state.output)}`
      return ""
    }
    case "task": {
      const prompt = str(state.input.prompt)
      let body = ""
      if (prompt) body += `\n> ${prompt}\n`
      if (state.output) body += `\n${state.output}\n`
      return body
    }
    case "grep":
    case "glob":
    case "list":
    case "webfetch": {
      if (state.output) return `\n${fence("", state.output)}`
      return ""
    }
    default: {
      // Fallback parity: flatten nested args into key paths, then raw output.
      let body = ""
      const args = flattenToolArgs(state.input)
      if (args.length) {
        body += `\n`
        for (const [key, value] of args) {
          body += `- \`${key}\`: ${value}\n`
        }
      }
      if (state.output) body += `\n${fence("", state.output)}`
      return body
    }
  }
}

function todoTitle(input: Record<string, unknown>): string {
  const todos = readTodos(input)
  if (todos.length && todos.every((t) => t.status === "pending")) return "Creating plan"
  if (todos.length && todos.every((t) => t.status === "completed")) return "Completing plan"
  return "Updating plan"
}

function formatTodos(input: Record<string, unknown>): string {
  const priority: Record<TodoItem["status"], number> = { in_progress: 0, pending: 1, completed: 2 }
  const todos = readTodos(input)
    .slice()
    .sort((a, b) => priority[a.status] - priority[b.status])
  if (!todos.length) return ""
  let body = `\n`
  for (const todo of todos) {
    const mark = todo.status === "completed" ? "x" : todo.status === "in_progress" ? "~" : " "
    body += `- [${mark}] ${todo.content}\n`
  }
  return body
}

type TodoItem = {
  content: string
  status: "pending" | "in_progress" | "completed"
}

function readTodos(input: Record<string, unknown>): TodoItem[] {
  const raw = input.todos
  if (!Array.isArray(raw)) return []
  const result: TodoItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    const status = record.status
    if (status !== "pending" && status !== "in_progress" && status !== "completed") continue
    result.push({ content: str(record.content), status })
  }
  return result
}

function bashOutput(state: Extract<ToolPart["state"], { status: "completed" }>): string {
  const output = getMeta(state, "output")
  if (typeof output === "string" && output) return output
  const stdout = getMeta(state, "stdout")
  if (typeof stdout === "string" && stdout) return stdout
  return state.output ?? ""
}

function getMeta(state: { metadata?: { [key: string]: unknown } }, key: string): unknown {
  return state.metadata?.[key]
}

function formatErrorLine(error: string): string {
  const marker = "Error: "
  return error.startsWith(marker) ? error.slice(marker.length) : error
}

// Fence content in a code block, escaping any embedded fences by widening ours
// so triple-backtick payloads can't break out of the block.
function fence(lang: string, content: string): string {
  let ticks = "```"
  while (content.includes(ticks)) ticks += "`"
  return `${ticks}${lang}\n${content}\n${ticks}\n`
}

function langFromPath(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? ""
  if (!ext || ext === filePath.toLowerCase()) return ""
  return ext
}

function str(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

// Converts nested objects/arrays into [path, value] pairs, matching web's
// FallbackTool flattening (e.g. {a:{b:1}} => [["a.b", "1"]]).
function flattenToolArgs(obj: unknown, prefix = ""): Array<[string, string]> {
  const entries: Array<[string, string]> = []
  if (typeof obj !== "object" || obj === null) return entries

  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (value !== null && typeof value === "object") {
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          const arrayPath = `${path}[${index}]`
          if (item !== null && typeof item === "object") {
            entries.push(...flattenToolArgs(item, arrayPath))
          } else {
            entries.push([arrayPath, primitive(item)])
          }
        })
      } else {
        entries.push(...flattenToolArgs(value, path))
      }
    } else {
      entries.push([path, primitive(value)])
    }
  }

  return entries
}

function primitive(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value)
  if (value == null) return ""
  return JSON.stringify(value)
}
