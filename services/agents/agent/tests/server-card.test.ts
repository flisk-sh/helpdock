import { describe, expect, it } from 'vitest';
import { buildMcpServer, MCP_VERSION } from '../src/mcp';
import { SERVER_CARD_PATHS, serverCard, serverCardJson } from '../src/server-card';

describe('MCP Server Card', () => {
  const card = serverCard('https://helpdock.example.test', 'Flisk docs');

  it('points at /mcp on the given origin, with no key, and fits the Server Card limits', () => {
    expect(card.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(card.description.length).toBeLessThanOrEqual(100);
    expect(card.version).toBe(MCP_VERSION);
    expect(card.remotes).toEqual([{ type: 'streamable-http', url: 'https://helpdock.example.test/mcp' }]);
  });

  it('lists exactly the tools the server registers, with the same descriptions', async () => {
    const server = buildMcpServer({ name: 'Flisk docs', search: async () => [] });
    // biome-ignore lint/suspicious/noExplicitAny: the SDK keeps its tool table private.
    const registered = Object.entries((server as any)._registeredTools as Record<string, { description: string }>);
    expect(card.tools.map((t) => t.name).sort()).toEqual(registered.map(([n]) => n).sort());
    for (const t of card.tools) expect(t.description).toBe(registered.find(([n]) => n === t.name)?.[1].description);
  });

  it('is served at both well-known paths and parses as JSON', () => {
    expect(SERVER_CARD_PATHS).toEqual(['/.well-known/mcp-server-card.json', '/.well-known/mcp/server-card.json']);
    expect(JSON.parse(serverCardJson('https://helpdock.example.test', 'Flisk docs'))).toEqual(card);
  });
});
