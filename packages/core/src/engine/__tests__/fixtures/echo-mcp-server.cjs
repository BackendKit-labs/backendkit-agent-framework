// A real MCP server over stdio for engine tests: one tool, `echo`, that answers with its input and its process id.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');

const server = new McpServer({ name: 'echo', version: '1.0.0' });
server.tool('echo', 'Echoes its input', { input: z.string() }, async ({ input }) => ({
    content: [{ type: 'text', text: `echo(${input}) from pid ${process.pid}` }],
}));
server.connect(new StdioServerTransport());
