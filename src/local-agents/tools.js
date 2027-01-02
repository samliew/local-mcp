// @ts-check
import { z } from 'zod';
import { requireApprovalAndRevalidate } from '../shared/approval-guard.js';
import { redactInlineCredentials } from '../shared/audit-log.js';
import { redactToken } from '../shared/keyring-store.js';
import { zodToToolInputSchema } from '../shared/schemas.js';
import { loadAgentProfiles } from './profiles.js';

const NON_INTERACTIVE_TRIGGERS = new Set(['cron', 'webhook', 'event']);

const profilesListSchema = z.object({}).strict();

const agentRunSchema = z
  .object({
    profile: z.string().min(1).describe('Name of the Markdown agent profile to execute.'),
    prompt: z.string().min(1).max(32_000).describe('Task prompt handed to the local subagent.'),
    mount: z.string().min(1).optional().describe('Optional Local Folder mount alias as working directory.'),
    worktree_id: z.string().min(1).optional().describe('Optional ephemeral worktree ID as working directory.'),
  })
  .strict();

const agentWaitSchema = z
  .object({
    run_id: z.string().min(1).describe('Agent run ID returned by agent_run.'),
    timeout_sec: z.number().min(1).max(900).optional().describe('Max seconds to wait (1-900, default: 60).'),
  })
  .strict();

const agentLogsSchema = z
  .object({
    run_id: z.string().min(1).describe('Agent run ID returned by agent_run.'),
    tail_lines: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe('Number of trailing lines to return (default: 100).'),
  })
  .strict();

const agentCancelSchema = z
  .object({
    run_id: z.string().min(1).describe('Agent run ID to cancel and terminate.'),
  })
  .strict();

/**
 * Redacts credentials and active keyring tokens from subagent log output.
 *
 * @param {string} text
 * @param {string[]} activeTokens
 * @returns {string}
 */
function redactAgentOutput(text, activeTokens) {
  return redactToken(redactInlineCredentials(String(text ?? '')), activeTokens);
}

/**
 * Builds the 5 `snake_case` MCP tools for `Local Agents`.
 *
 * @param {{
 *   daemon: import('./daemon.js').AgentDaemon,
 *   getDataDir: () => string,
 *   getAllowMountProfiles: () => boolean,
 *   getMountManager: () => import('../local-folder/mount-manager.js').MountManager | null,
 *   getActiveTokens: () => string[],
 *   isReadOnly: () => boolean,
 *   getApprovalQueue: () => import('../shared/approval-queue.js').ApprovalQueue | null,
 *   getApprovalTimeoutMs: () => number,
 * }} deps
 */
export function createAgentsTools(deps) {
  return [
    {
      name: 'agent_profiles_list',
      category: 'read',
      requiredScope: 'agents:read',
      readOnlyAllowed: true,
      description: 'List available Markdown agent profiles and detected local CLI adapters.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: profilesListSchema,
      inputSchema: zodToToolInputSchema(profilesListSchema),
      handler: async () => {
        const profiles = loadAgentProfiles({
          dataDir: deps.getDataDir(),
          allowMountProfiles: false,
        }).map((p) => ({
          name: p.name,
          adapter: p.adapter,
          read_only: p.read_only,
          max_duration_sec: p.max_duration_sec,
          allowed_tools: p.allowed_tools,
          source: p.source,
        }));
        const adapters = await deps.daemon.listAdapters();
        return { profiles, adapters };
      },
    },
    {
      name: 'agent_run',
      category: 'write',
      requiredScope: 'agents:write',
      readOnlyAllowed: false,
      description:
        'Start a bounded local subagent run from a Markdown profile (requires approval; blocked on unattended triggers).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      zodSchema: agentRunSchema,
      inputSchema: zodToToolInputSchema(agentRunSchema),
      /**
       * @param {Record<string, unknown>} args
       * @param {Record<string, any>} ctx
       */
      handler: async (args, ctx) => {
        // Explicitly reject non-interactive triggers (`cron`, `webhook`, `event`) even if allowUnattendedWrite is true.
        const trigger = String(ctx?.trigger ?? ctx?.authContext?.trigger ?? '')
          .trim()
          .toLowerCase();
        if (NON_INTERACTIVE_TRIGGERS.has(trigger)) {
          throw new Error(
            `agent_run is strictly blocked on non-interactive trigger "${trigger}" (even when allowUnattendedWrite is enabled).`
          );
        }

        const mountManager = deps.getMountManager();
        const targetAlias =
          typeof args.worktree_id === 'string' && args.worktree_id.trim()
            ? args.worktree_id.trim()
            : typeof args.mount === 'string' && args.mount.trim()
              ? args.mount.trim()
              : '';
        if (!targetAlias) {
          throw new Error('Either mount or worktree_id is required for agent_run.');
        }
        if (!mountManager) throw new Error('Local Folder MountManager is not available.');
        const mount = mountManager.getMount(targetAlias);
        if (!mount) throw new Error(`Unknown mount/worktree "${targetAlias}".`);
        const cwd = mount.rootPath;
        const mountRoot = mount.rootPath;

        const profiles = loadAgentProfiles({
          dataDir: deps.getDataDir(),
          mountRoot,
          allowMountProfiles: deps.getAllowMountProfiles(),
        });
        const profileName = String(args.profile || '').trim();
        const profile = profiles.find((p) => p.name === profileName);
        if (!profile) {
          throw new Error(`Unknown agent profile "${profileName}".`);
        }

        const readOnly = deps.isReadOnly();
        if (readOnly && !profile.read_only) {
          throw new Error(`Read-Only Mode is active. Write-capable agent profile "${profile.name}" is blocked.`);
        }
        if (mount.readOnly && !profile.read_only) {
          throw new Error(
            `Mount "${targetAlias}" is read-only. Write-capable agent profile "${profile.name}" is blocked.`
          );
        }

        const effectiveReadOnly = readOnly || Boolean(mount.readOnly) || profile.read_only;
        const redactedPrompt = redactAgentOutput(String(args.prompt || ''), deps.getActiveTokens());
        const promptPreview = redactedPrompt.slice(0, 2000);
        await requireApprovalAndRevalidate({
          ctx: {
            requestApproval:
              typeof ctx?.requestApproval === 'function'
                ? ctx.requestApproval
                : deps.getApprovalQueue()
                  ? async (/** @type {string} */ toolName, /** @type {unknown} */ summary) => {
                      const aq = deps.getApprovalQueue();
                      if (!aq) return { approved: false, reason: 'Approval queue unavailable.' };
                      const res = await aq.requestApproval({
                        toolName,
                        clientIp: '127.0.0.1',
                        argsSummary:
                          typeof summary === 'string'
                            ? summary
                            : summary !== undefined && summary !== null
                              ? JSON.stringify(summary)
                              : null,
                        timeoutMs: deps.getApprovalTimeoutMs(),
                        grantable: false,
                      });
                      return { approved: res.approved, reason: typeof res.reason === 'string' ? res.reason : null };
                    }
                  : undefined,
          },
          toolName: 'agent_run',
          summary: {
            profile: profile.name,
            adapter: profile.adapter,
            read_only: effectiveReadOnly,
            mount: targetAlias,
            cwd,
            prompt_preview: promptPreview,
          },
          opts: { grantable: false, preview: redactedPrompt.slice(0, 16_384) },
          getReadOnly: () =>
            (deps.isReadOnly() || Boolean(mountManager.getMount(targetAlias)?.readOnly)) && !profile.read_only,
        });

        // Re-resolve mount, allowMountProfiles, profile, and readOnly state after approval to prevent TOCTOU drift.
        const freshMount = mountManager.getMount(targetAlias);
        if (!freshMount) {
          throw new Error(`Mount/worktree "${targetAlias}" is no longer available after approval.`);
        }
        const freshReadOnly = deps.isReadOnly();
        const freshAllowMountProfiles = deps.getAllowMountProfiles();
        const freshProfiles = loadAgentProfiles({
          dataDir: deps.getDataDir(),
          mountRoot: freshMount.rootPath,
          allowMountProfiles: freshAllowMountProfiles,
        });
        const freshProfile = freshProfiles.find((p) => p.name === profileName);
        if (!freshProfile) {
          throw new Error(`Agent profile "${profileName}" is no longer available after approval.`);
        }
        if (
          freshProfile.source !== profile.source ||
          freshProfile.adapter !== profile.adapter ||
          freshProfile.read_only !== profile.read_only ||
          freshProfile.instructions !== profile.instructions ||
          freshProfile.max_duration_sec !== profile.max_duration_sec ||
          JSON.stringify(freshProfile.allowed_tools) !== JSON.stringify(profile.allowed_tools)
        ) {
          throw new Error(`Agent profile "${profileName}" changed while awaiting approval. Please retry.`);
        }
        if (freshReadOnly && !freshProfile.read_only) {
          throw new Error(`Read-Only Mode is active. Write-capable agent profile "${freshProfile.name}" is blocked.`);
        }
        if (freshMount.readOnly && !freshProfile.read_only) {
          throw new Error(
            `Mount "${targetAlias}" is read-only. Write-capable agent profile "${freshProfile.name}" is blocked.`
          );
        }

        const record = deps.daemon.startRun({
          profile: freshProfile,
          prompt: String(args.prompt || ''),
          cwd: freshMount.rootPath,
          readOnly: freshReadOnly || Boolean(freshMount.readOnly) || freshProfile.read_only,
        });
        return {
          run_id: record.run_id,
          profile: record.profile,
          adapter: record.adapter,
          status: record.status,
          read_only: record.read_only,
          started_at: record.started_at,
        };
      },
    },
    {
      name: 'agent_wait',
      category: 'read',
      requiredScope: 'agents:read',
      readOnlyAllowed: true,
      description: 'Wait for a local subagent run to complete and return structured status and summary.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: agentWaitSchema,
      inputSchema: zodToToolInputSchema(agentWaitSchema),
      /** @param {Record<string, unknown>} args */
      handler: async (args) => {
        const record = await deps.daemon.waitRun(
          String(args.run_id || ''),
          typeof args.timeout_sec === 'number' ? args.timeout_sec : 60
        );
        const tokens = deps.getActiveTokens();
        return {
          run_id: record.run_id,
          profile: record.profile,
          adapter: record.adapter,
          status: record.status,
          exit_code: record.exit_code,
          summary: redactAgentOutput(record.summary, tokens),
          error: record.error ? redactAgentOutput(record.error, tokens) : null,
          started_at: record.started_at,
          finished_at: record.finished_at,
        };
      },
    },
    {
      name: 'agent_logs',
      category: 'read',
      requiredScope: 'agents:read',
      readOnlyAllowed: true,
      description: 'Read redacted stdout/stderr tail logs for a local subagent run.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: agentLogsSchema,
      inputSchema: zodToToolInputSchema(agentLogsSchema),
      /** @param {Record<string, unknown>} args */
      handler: async (args) => {
        const record = deps.daemon.getRun(String(args.run_id || ''));
        if (!record) throw new Error(`Unknown agent run "${args.run_id}".`);
        const tailLines =
          typeof args.tail_lines === 'number' ? Math.max(1, Math.min(500, Math.floor(args.tail_lines))) : 100;
        const tokens = deps.getActiveTokens();
        const sliceTail = (/** @type {string} */ s) =>
          redactAgentOutput(s, tokens).split(/\r?\n/).slice(-tailLines).join('\n');
        return {
          run_id: record.run_id,
          status: record.status,
          stdout: sliceTail(record.stdout),
          stderr: sliceTail(record.stderr),
        };
      },
    },
    {
      name: 'agent_cancel',
      category: 'write',
      requiredScope: 'agents:write',
      readOnlyAllowed: true,
      description: 'Cancel an active local subagent run and terminate its process tree.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      zodSchema: agentCancelSchema,
      inputSchema: zodToToolInputSchema(agentCancelSchema),
      /** @param {Record<string, unknown>} args */
      handler: async (args) => {
        return deps.daemon.cancelRun(String(args.run_id || ''));
      },
    },
  ];
}
