#!/usr/bin/env node
// MCP server (stdio) exposing RedNote to Claude Code. Every tool is a thin call into the local API.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { call, callRead, JobPending, runJob, waitJob } from './client.js';

const server = new McpServer({ name: 'rednote', version: '0.1.0' });

const text = (data: unknown) => ({ content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) =>
  e instanceof JobPending
    ? text({ job_id: e.jobId, status: e.status, note: 'Still queued or running (a batch task may be ahead of it). Call xhs_job with this job_id for the result; do not submit the same request again.' })
    : { isError: true, content: [{ type: 'text' as const, text: `RedNote error: ${(e as Error).message}` }] };
/** MCP clients time out long calls; wait at most this long, then hand back a job_id. */
const MCP_WAIT_SEC = 50;

server.registerTool(
  'xhs_search',
  {
    description: 'Search Xiaohongshu (小红书) by keyword through the logged-in RedNote browser. Returns notes with likes/collects/comments and URLs. Does not write anything to the vault. Counts toward the daily list quota.',
    inputSchema: {
      keyword: z.string().min(1),
      limit: z.number().int().min(1).max(100).optional(),
      min_likes: z.number().int().min(0).optional(),
      min_comments: z.number().int().min(0).optional(),
      min_collects: z.number().int().min(0).optional(),
    },
  },
  async args => {
    try {
      return text(await runJob('/search', args, MCP_WAIT_SEC));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  'xhs_fetch',
  {
    description: 'Open one Xiaohongshu note (URL with xsec_token, or a note_id seen before) and export it as Markdown into the RedNote vault. Returns the file path and Markdown. Video notes get a transcript. Counts one detail view toward the daily quota.',
    inputSchema: { url: z.string().optional(), note_id: z.string().regex(/^[0-9a-f]{24}$/).optional(), task: z.string().optional() },
  },
  async args => {
    if (!args.url && !args.note_id) return fail(new Error('url or note_id required'));
    try {
      return text(await runJob('/fetch', args, MCP_WAIT_SEC));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  'xhs_refresh',
  {
    description: 'Refresh likes/collects/comments of already exported notes (frontmatter only; body unchanged). Pass either 1–50 note_ids or a task name to refresh all exported notes tagged with that task.',
    inputSchema: { note_ids: z.array(z.string().regex(/^[0-9a-f]{24}$/)).min(1).max(50).optional(), task: z.string().min(1).optional() },
  },
  async args => {
    if (Boolean(args.note_ids) === Boolean(args.task)) return fail(new Error('provide either note_ids or task'));
    try {
      return text(await runJob('/refresh', args, MCP_WAIT_SEC));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  'xhs_tasks',
  {
    description: 'List batch tasks and recent runs, or queue a task to run now (pass run_task_id).',
    inputSchema: { run_task_id: z.number().int().optional() },
  },
  async args => {
    try {
      if (args.run_task_id !== undefined) return text(await call('POST', `/tasks/${args.run_task_id}/run`));
      return text(await callRead('/tasks'));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  'xhs_job',
  {
    description: 'Get the result of a RedNote job that an earlier xhs_search / xhs_fetch / xhs_refresh call returned as still running (waits up to ~50s).',
    inputSchema: { job_id: z.number().int().min(1) },
  },
  async args => {
    try {
      return text(await waitJob(args.job_id, MCP_WAIT_SEC));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  'xhs_status',
  { description: 'RedNote status: running job, paused state (captcha/login needs a human), today\'s quota usage.', inputSchema: {} },
  async () => {
    try {
      return text(await callRead('/status'));
    } catch (e) {
      return fail(e);
    }
  },
);

await server.connect(new StdioServerTransport());
