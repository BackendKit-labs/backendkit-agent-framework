#!/usr/bin/env node
import { AgentMCPServer } from '@backendkit-labs/mcp-server';
import type { CallbackTransport } from '@backendkit-labs/agent-core';
import { z } from 'zod';
import { CWD, createEngine } from './engine';

const PORT = parseInt(process.env.PORT ?? '3010', 10);

const server = new AgentMCPServer({
    name:    'git-analyst',
    version: '1.0.0',
    port:    PORT,
    tools: [
        {
            name:        'git_summarize',
            description: 'Summarize recent git commits grouped by features, bug fixes, and chores.',
            schema: {
                cwd:         z.string().optional().describe('Repository path (defaults to server cwd)'),
                max_commits: z.number().optional().describe('Number of commits to analyze (default 20)'),
            },
            buildPrompt: ({ cwd, max_commits }: { cwd?: string; max_commits?: number }) =>
                `Call git_log with ${JSON.stringify({ cwd: cwd ?? CWD, max_commits: max_commits ?? 20 })}\n` +
                `Then write a concise summary grouped by: Features, Bug Fixes, and Chores. Be brief.`,
        },
        {
            name:        'git_diff_review',
            description: 'Review a git diff and identify bugs, security issues, and missing tests.',
            schema: {
                diff: z.string().describe('The output of git diff to review'),
            },
            buildPrompt: ({ diff }: { diff: string }) =>
                `Review this git diff. Identify: potential bugs, security issues, missing test cases, ` +
                `and positive highlights. Be concise.\n\n\`\`\`diff\n${diff}\n\`\`\``,
        },
        {
            name:        'git_release_notes',
            description: 'Generate professional release notes in markdown from recent commits.',
            schema: {
                cwd:      z.string().optional().describe('Repository path'),
                from_tag: z.string().optional().describe('Starting tag or commit SHA (e.g. v1.0.0)'),
            },
            buildPrompt: ({ cwd, from_tag }: { cwd?: string; from_tag?: string }) => {
                const args = from_tag ? { cwd: cwd ?? CWD, from_ref: from_tag } : { cwd: cwd ?? CWD, max_commits: 30 };
                return (
                    `Call git_log with ${JSON.stringify(args)}\n` +
                    `Then generate professional release notes in markdown format. ` +
                    `Sections: ## Features, ## Bug Fixes, ## Breaking Changes. ` +
                    `Skip commits with no user-facing impact.`
                );
            },
        },
    ],
    engineFactory: (transport: CallbackTransport) => createEngine(transport),
});

process.on('SIGINT', () => {
    process.stderr.write('\n[git-analyst] shutting down…\n');
    setTimeout(() => process.exit(0), 1000);
    server.stop().then(() => process.exit(0)).catch(() => process.exit(1));
});

server.start().catch(err => { console.error(err); process.exit(1); });
