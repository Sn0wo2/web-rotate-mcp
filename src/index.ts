#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import type { FetchProviderConfig, SearchProviderConfig, URLList } from "web-rotate-core"
import { FETCH_PROVIDERS, fetchWeb, RotateConfigError, SEARCH_PROVIDERS, searchWeb } from "web-rotate-core"
import { z } from "zod"
import pkg from "../package.json"

const ENV_REFERENCE_PATTERN = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/
const URL_WRAPPER_PATTERN = /^[\s"'<]+|[\s"'>]+$/g
const URL_PROTOCOL_PATTERN = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//
const FORMAT_ALIASES = new Map(Object.entries({ text: "text", txt: "text", plain: "text", html: "html", htm: "html" }))

const providerConfig = <T>(registry: readonly { id: string }[]) =>
  z
    .looseObject({
      providers: z
        .partialRecord(z.enum(registry.map(({ id }) => id)), z.looseObject({ enabled: z.boolean().optional() }))
        .default({}),
    })
    .prefault({})
    .transform(
      ({ providers, ...options }) =>
        ({
          ...options,
          providers: Object.fromEntries(
            registry.flatMap(({ id }) => {
              const { enabled, ...entry } = providers[id] ?? {}
              return enabled === false ? [] : [[id, entry]]
            }),
          ),
        }) as T,
    )

const configSchema = z.object({
  timeoutMs: z.coerce.number().positive().catch(60_000),
  search: providerConfig<SearchProviderConfig>(SEARCH_PROVIDERS),
  fetch: providerConfig<FetchProviderConfig>(FETCH_PROVIDERS),
})

const rawConfig = process.env.WEB_ROTATE_CONFIG?.trim()
let config: z.output<typeof configSchema>
try {
  config = configSchema.parse(
    JSON.parse(rawConfig || "{}", (_key, value) => {
      const name = typeof value === "string" ? ENV_REFERENCE_PATTERN.exec(value)?.[1] : undefined
      return name === undefined ? value : process.env[name]
    }),
  )
  const aborted = AbortSignal.abort()
  const ignoreAbort = (error: unknown) => {
    if (error !== aborted.reason) throw error
  }
  await searchWeb({ queries: ["config"], signal: aborted, config: config.search }).catch(ignoreAbort)
  await fetchWeb({ urls: ["https://example.com"], format: "markdown", signal: aborted, config: config.fetch }).catch(
    ignoreAbort,
  )
} catch (error) {
  console.error(
    "[web-rotate-mcp] invalid WEB_ROTATE_CONFIG:",
    error instanceof z.ZodError ? z.prettifyError(error) : String(error),
  )
  process.exit(1)
}

const server = new McpServer({ name: pkg.name, version: pkg.version })

server.registerTool(
  "websearch",
  {
    description:
      "Search the web using multi-provider rotation with automatic fallback. " +
      "Returns ranked results. " +
      "Results are numbered [1], [2], ...; when a statement relies on a result, " +
      "cite it as [n] together with its URL.",
    inputSchema: { query: z.string().trim().min(1).describe("Search query") },
    annotations: { readOnlyHint: true },
  },
  async ({ query }, extra) => {
    const signal = AbortSignal.any([extra.signal, AbortSignal.timeout(config.timeoutMs)])
    const { results, responses } = await searchWeb({ queries: [query], signal, config: config.search }).catch(
      (cause: unknown) => {
        throw new Error(
          `websearch: ${signal.aborted ? "request timed out" : cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        )
      },
    )
    const answers = responses.flatMap(({ answer }) => answer?.trim() || [])
    const sources = new Map(results.map((item) => [item.url, item]))
    for (const citation of responses.flatMap(({ citations }) => citations ?? []))
      if (!sources.has(citation.url)) sources.set(citation.url, citation)
    if (!(sources.size || answers.length)) throw new Error(`websearch: no results for ${query}`)
    return {
      content: [
        {
          type: "text",
          text: [
            ...answers,
            ...[...sources.values()].map((item, index) =>
              [`[${index + 1}] ${item.title ?? item.url}`, item.url, item.content || item.snippets?.join("\n")]
                .filter(Boolean)
                .join("\n"),
            ),
          ].join("\n\n"),
        },
      ],
    }
  },
)

server.registerTool(
  "webfetch",
  {
    description:
      "Fetch one or more URLs and return their content as markdown (default), text, or html; " +
      "image URLs may be returned as a media attachment. Read-only; " +
      "prefer a more targeted tool when one is available. " +
      "Cite the source URL when a statement relies on fetched content.",
    inputSchema: {
      url: z
        .union([z.string(), z.array(z.string()).max(20)], { error: "expected a URL or an array of up to 20 URLs" })
        .describe("http(s) URL, or an array of URLs"),
      format: z.preprocess(
        (value) => FORMAT_ALIASES.get(String(value).trim().toLowerCase()),
        z.enum(["text", "markdown", "html"]).default("markdown"),
      ),
      timeout: z.preprocess(
        (value) => (value == null ? undefined : Math.min(Number(value), 120)),
        z.number().min(1).max(120).default(30).describe("seconds"),
      ),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ url, format, timeout }, extra) => {
    const urls = [url]
      .flat()
      .flatMap((value) => value.replace(URL_WRAPPER_PATTERN, "") || [])
      .map((value) => {
        const parsed = URL.parse(
          value.startsWith("//") ? `https:${value}` : URL_PROTOCOL_PATTERN.test(value) ? value : `https://${value}`,
        )
        if (!parsed) throw new Error(`webfetch: invalid URL: ${value}`)
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
          throw new Error("webfetch: only HTTP(S) URLs are supported")
        return parsed.href
      })
    if (!urls.length) throw new Error("webfetch: url is required")
    const signal = AbortSignal.any([extra.signal, AbortSignal.timeout(timeout * 1000)])
    const outcome = await fetchWeb({ urls: urls as URLList, format, signal, config: config.fetch }).catch(
      (cause: unknown) => {
        const message = cause instanceof Error ? cause.message : String(cause)
        throw new Error(
          `webfetch: ${signal.aborted ? "request timed out" : cause instanceof RotateConfigError ? message : `failed to fetch ${urls.join(", ")}: ${message}`}`,
          { cause },
        )
      },
    )
    if (outcome.type === "image")
      return {
        content: [
          { type: "text", text: `Image fetched successfully: ${outcome.url}` },
          { type: "image", data: outcome.base64, mimeType: outcome.mime },
        ],
      }
    return {
      content: outcome.pages.map((page, index) => {
        return {
          type: "text" as const,
          text: page.error
            ? `FAILED ${page.url}: ${page.error}`
            : `SUCCESS ${urls.length > 1 ? `[${index + 1}] ` : ""}${page.url}\n\n${page.content ?? ""}`,
        }
      }),
    }
  },
)

await server.connect(new StdioServerTransport())
console.error(`[web-rotate-mcp] ready (config: ${rawConfig ? "WEB_ROTATE_CONFIG" : "defaults"})`)
