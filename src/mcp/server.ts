/**
 * MCP wiring. Uses the SDK's low-level `Server` so tool input schemas come straight from
 * Effect Schema (one source of truth) instead of a parallel set of zod schemas.
 *
 *   tools/list ──▶ name, description, JSON Schema (from Effect Schema), read-only annotations
 *   tools/call ──▶ tool.call(args) on the shared runtime ──▶ JSON text | isError with an actionable message
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import {
  type CallToolResult,
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool as McpTool
} from "@modelcontextprotocol/sdk/types.js"
import { Cause, Exit, type ManagedRuntime, Option } from "effect"
import { type Tool, TOOLS, type ToolDeps } from "../app/tools.ts"
import { type AppError, describeError } from "../domain/errors.ts"

export const SERVER_INFO = { name: "autotrain", version: "0.1.0" } as const

export const SERVER_INSTRUCTIONS = [
  "Autotrain connects to the athlete's Garmin Connect data (official, read-only Personal API) and runs deterministic engines.",
  "plan_week builds a weekly running + functional strength menu; plan_season outlines every week to the goal race; " +
    "project_race projects a finish-time range. Their numbers come from fixed rules and the athlete's data: present them as " +
    "returned, explain them using the `rationale`, `assumptions` and `basis` fields, and never invent or adjust numbers.",
  "If something looks wrong, call athlete_profile to see the HR zones, training days, goal and past races in use and where " +
    "each came from. Races and goals live in the athlete's profile, which Garmin cannot know: when the athlete states a " +
    "goal race or a past result, save it with update_profile (read athlete_profile first; pastRaces is replaced whole).",
  "garmin_activities, garmin_wellness and training_load show the underlying data. garmin_get reads any other Personal API endpoint raw.",
  "Nothing can be written to Garmin: the Personal API is read-only, so workouts cannot be pushed to the watch. " +
    "update_profile is the only tool that writes, and only to the athlete's own profile."
].join("\n")

const textResult = (text: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {})
})

export const toCallToolResult = (exit: Exit.Exit<unknown, AppError>): CallToolResult =>
  Exit.match(exit, {
    onSuccess: (value) => textResult(JSON.stringify(value, null, 2)),
    onFailure: (cause) => {
      const failure = Cause.failureOption(cause)
      if (Option.isSome(failure)) return textResult(describeError(failure.value), true)
      if (Cause.isInterruptedOnly(cause)) return textResult("Request was cancelled.", true)
      return textResult(`Internal error in autotrain: ${Cause.pretty(cause).split("\n").slice(0, 6).join("\n")}`, true)
    }
  })

export const listTools = (tools: ReadonlyArray<Tool>): Array<McpTool> =>
  tools.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema as McpTool["inputSchema"],
    annotations: {
      title: t.title,
      readOnlyHint: t.annotations.readOnly,
      destructiveHint: t.annotations.destructive,
      idempotentHint: t.annotations.idempotent,
      openWorldHint: t.annotations.openWorld
    }
  }))

export const createMcpServer = (
  runtime: ManagedRuntime.ManagedRuntime<ToolDeps, never>,
  tools: ReadonlyArray<Tool> = TOOLS
): Server => {
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS })
  const byName = new Map(tools.map((t) => [t.name, t]))

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listTools(tools) }))

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const tool = byName.get(request.params.name)
    if (tool === undefined) return textResult(`Unknown tool: ${request.params.name}`, true)
    const exit = await runtime.runPromiseExit(tool.call(request.params.arguments ?? {}), { signal: extra.signal })
    return toCallToolResult(exit)
  })

  return server
}
