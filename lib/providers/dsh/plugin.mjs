// Entry point of the optional local DSH bundle. Neither package is needed
// by any other bridge client; both are supplied by the DSH host.
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { attachDsh } from './runtime.mjs';

export const name = 'multi-agent-bridge';
export const inject = ['agents', 'tools', 'workspaceRegistry'];

export async function apply(ctx) {
  const host = await attachDsh(ctx, { defineTool, createUserMessage });
  ctx.effect(() => () => host.close(), 'bridge.close');
}
