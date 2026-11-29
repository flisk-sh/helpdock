// The MCP Server Card, so a client or scanner can find the /mcp server from this host's /.well-known.
// The version and the tools come from src/mcp.ts, the same place the server registers them, so the card cannot list
// a tool the server does not have. It describes the root /mcp; every repository's own /owner/repo/mcp has the same two tools.
import { MCP_VERSION, mcpTools } from './mcp';

// Both paths are in use for the card: byte-identical answers.
export const SERVER_CARD_PATHS = ['/.well-known/mcp-server-card.json', '/.well-known/mcp/server-card.json'];

export function serverCard(origin: string, docsName: string) {
  const tools = mcpTools(docsName);
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
    name: 'si.flisk/helpdock',
    title: 'Helpdock',
    description: "Search a GitHub repo's docs and ask its help center. Read-only, no key.",
    version: MCP_VERSION,
    websiteUrl: `${origin}/`,
    remotes: [{ type: 'streamable-http', url: `${origin}/mcp` }],
    tools: Object.entries(tools).map(([name, description]) => ({ name, description, annotations: { readOnlyHint: true, openWorldHint: false } })),
  };
}

export const serverCardJson = (origin: string, docsName: string) => `${JSON.stringify(serverCard(origin, docsName), null, 2)}\n`;
