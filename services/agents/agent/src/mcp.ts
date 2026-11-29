// The public MCP endpoint (POST /mcp): visitors add https://helpdock.flisk.si/mcp to their own AI (Claude, ChatGPT,
// Cursor, Codex) and it searches these docs itself. Read-only on purpose: adding pages stays behind the admin token
// (POST /docs, or the local tools server's add_doc).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { type Answer, dedupeHits, extractiveAnswer, type LinkFor, type SearchHit, toSources } from './docs';
import { htmlToMarkdown } from './github';

export interface McpDeps {
  /** Whose docs these are: "Flisk docs" or "owner/repo". */
  name: string;
  search(query: string, limit: number): Promise<SearchHit[]>;
  link?: LinkFor;
  /** A hit's page inside the help center, returned next to its GitHub link. */
  page?: LinkFor;
}

export const MCP_VERSION = '1.0.0';

/** The two tools, described for one set of docs. buildMcpServer registers them and the MCP Server Card publishes them. */
export const mcpTools = (name: string) => ({
  search_docs:
    `Full-text search of the ${name} documentation. Returns matching sections with an excerpt, the page ` +
    'title, the section, the file and a link. Use it to find what the docs say before answering.',
  ask_help_center:
    `Ask the ${name} help center a question. Returns the best matching passages, numbered, with their ` +
    'sources and links. Answer the user from these passages and cite them as [n].',
});

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] });

export function buildMcpServer(deps: McpDeps): McpServer {
  const server = new McpServer({ name: `helpdock: ${deps.name}`, title: `Helpdock MCP: ${deps.name}`, version: MCP_VERSION });
  const tools = mcpTools(deps.name);

  server.registerTool(
    'search_docs',
    {
      description: tools.search_docs,
      inputSchema: { query: z.string().min(1).max(500), limit: z.number().int().min(1).max(20).optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      const hits = dedupeHits(await deps.search(query, (limit ?? 5) * 2)).slice(0, limit ?? 5);
      const sources = toSources(query, hits, deps.link, htmlToMarkdown, deps.page).map(({ excerpt: _md, ...src }) => src);
      return text({ query, hits: sources });
    },
  );

  server.registerTool(
    'ask_help_center',
    {
      description: tools.ask_help_center,
      inputSchema: { question: z.string().min(1).max(500) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      const answer: Answer = extractiveAnswer(question, await deps.search(question, 10), deps.link, htmlToMarkdown, deps.page);
      return text({ reply: answer.reply, sources: answer.sources.map(({ excerpt: _md, ...src }) => src) });
    },
  );

  return server;
}

// A new server and transport per request keeps the endpoint stateless, so a restart or a sleeping free instance loses
// no MCP session.
export async function handleMcp(req: IncomingMessage, res: ServerResponse, body: unknown, deps: McpDeps) {
  // The SDK answers 406 unless the client accepts both JSON and an event stream. Some directory checks send only JSON,
  // so accept either: this endpoint returns plain JSON, which is valid Streamable HTTP for a server with no streams.
  const accept = req.headers.accept ?? '';
  if (!accept.includes('application/json') || !accept.includes('text/event-stream')) req.headers.accept = 'application/json, text/event-stream';
  const server = buildMcpServer(deps);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
