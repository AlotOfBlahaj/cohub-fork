import { randomUUID } from "node:crypto";
import {
  GENERATION_HOOK_EVENT,
  PROMPT_HOOK_BLOCK_EXIT_CODE,
  type GenerationHookContext,
  type GenerationHookInput,
  type PromptHookAsk,
  type PromptHookRun,
  type PromptHookScope,
  type SpaceHookEventEnvelope,
} from "@cohub/protocol";
import { buildSpaceHookEnv, mergeSpaceHookExecutionEnv } from "./context.js";
import { buildPlatformHookEnv } from "./platform.js";
import { clipHookReason, HookAskRejected, parseHookOutput, PROMPT_HOOK_INPUT_MAX_BYTES, promptHookMatches, readHookAsk, type PromptHookAudit, type PromptHookExecution, type PromptHookRef } from "./prompt.js";
import type { PromptHooksServiceDependencies } from "./prompt-service.js";

export type GenerationHookAsked = { path: string; scope: PromptHookScope; ask: PromptHookAsk; data: unknown };

export type GenerationHooksOutcome = {
  taskRunId: string;
  runs: PromptHookRun[];
  blocked: { path: string; reason: string; askId: string | null } | null;
  asked: GenerationHookAsked | null;
  permitAskIds: string[];
};

export type GenerationHooksRunInput = {
  context: Omit<GenerationHookContext, "canAsk"> & { sessionId: string };
  prepare(): Promise<Pick<GenerationHookInput, "request" | "quoteUsd" | "turn"> & { answers: ReadonlyMap<string, NonNullable<GenerationHookInput["ask"]>> }>;
  canAsk: boolean;
};

export type GenerationHooksRunner = { run(input: GenerationHooksRunInput): Promise<GenerationHooksOutcome | null> };

export function createGenerationHooksService(deps: Pick<PromptHooksServiceDependencies, "loadSpaceHooks" | "loadPlatformHooks" | "runPlatformHook" | "resolveSpaceOwner" | "runSpaceHook" | "recordTaskRun" | "logger">): GenerationHooksRunner {
  const logger = deps.logger ?? console;
  return {
    async run({ context, prepare, canAsk }) {
      const [spaceDefinitions, platformDefinitions] = await Promise.all([
        deps.loadSpaceHooks(context.spaceId).catch((error: unknown) => {
          logger.warn(`[GenerationHooks] failed to load Space hooks spaceId=${context.spaceId}: ${error instanceof Error ? error.message : String(error)}`);
          return [];
        }),
        deps.loadPlatformHooks(),
      ]);
      const matching = (definitions: PromptHookRef["definition"][], scope: PromptHookScope): PromptHookRef[] =>
        definitions.filter((definition) => promptHookMatches(definition, context, GENERATION_HOOK_EVENT)).map((definition) => ({ scope, definition }));
      const spaceHooks = matching(spaceDefinitions, "space");
      const platformHooks = matching(platformDefinitions, "platform");
      if (!spaceHooks.length && !platformHooks.length) return null;
      const spaceOwnerId = spaceHooks.length ? await deps.resolveSpaceOwner(context.spaceId) : null;
      // Space hooks run as the Space owner; platform hooks run without one.
      const hooks = spaceOwnerId ? [...spaceHooks, ...platformHooks] : platformHooks;
      if (!hooks.length) return null;
      const ownerUserId = spaceOwnerId ?? context.userId;
      const { request, quoteUsd, turn, answers } = await prepare();

      const taskRunId = randomUUID();
      const startedAt = Date.now();
      const event: SpaceHookEventEnvelope = {
        id: taskRunId, type: GENERATION_HOOK_EVENT, timestamp: startedAt, spaceId: context.spaceId, sessionId: context.sessionId,
        payload: { source: context.source, model: request.model },
      };
      const runs: PromptHookRun[] = [];
      const audit: PromptHookAudit[] = [];
      let blocked: GenerationHooksOutcome["blocked"] = null;
      let asked: GenerationHookAsked | null = null;
      const permitAskIds: string[] = [];

      for (const { scope, definition } of hooks) {
        const { path } = definition;
        const ask = answers.get(path);
        const input = JSON.stringify({ event: GENERATION_HOOK_EVENT, context: { ...context, canAsk }, request, quoteUsd, turn, ...(ask ? { ask } : {}) } satisfies GenerationHookInput);
        const hookEnv = buildSpaceHookEnv({ event, hookPath: path, taskRunId, eventActorUserId: context.userId, executionUserId: ownerUserId });
        const hookStartedAt = Date.now();
        const execution: PromptHookExecution = Buffer.byteLength(input) > PROMPT_HOOK_INPUT_MAX_BYTES
          ? { exitCode: null, stdout: "", stderr: "", error: `hook input exceeds ${PROMPT_HOOK_INPUT_MAX_BYTES} bytes` }
          : await (scope === "space"
              ? deps.runSpaceHook({ spaceId: context.spaceId, sessionId: context.sessionId, ownerUserId, taskRunId, definition, input, env: mergeSpaceHookExecutionEnv({ userEnv: definition.env, hookEnv }) })
              : deps.runPlatformHook({ definition, input, env: buildPlatformHookEnv(definition, hookEnv) })
            ).catch((error: unknown) => ({ exitCode: null, stdout: "", stderr: "", error: error instanceof Error ? error.message : String(error) }));

        let run: PromptHookRun;
        if (execution.exitCode === PROMPT_HOOK_BLOCK_EXIT_CODE) {
          run = { path, scope, status: "blocked", durationMs: 0, error: clipHookReason(execution.stderr) || "Blocked by generation hook" };
        } else if (!execution.error && execution.exitCode === 0) {
          try {
            const parsed = execution.stdout.trim() ? parseHookOutput(execution.stdout) : {};
            const question = readHookAsk(parsed);
            if (question && ask) throw new HookAskRejected("asked again after an answer");
            if (question && !canAsk) throw new HookAskRejected(question.ask.title ?? "Needs a confirmation nobody can give here");
            if (question) asked = { path, scope, ...question };
            run = { path, scope, status: question ? "asked" : "passed", durationMs: 0 };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            run = error instanceof HookAskRejected
              ? { path, scope, status: "blocked", durationMs: 0, error: clipHookReason(message) }
              : { path, scope, status: "failed", durationMs: 0, error: clipHookReason(`invalid output: ${message}`) };
          }
        } else {
          const stderr = clipHookReason(execution.stderr);
          // A platform hook's output goes to the service log only.
          if (scope === "platform") logger.warn(`[GenerationHooks] platform hook failed ${path}: ${execution.error ?? ""} exit=${execution.exitCode ?? "none"} stderr=${stderr}`);
          run = { path, scope, status: "failed", durationMs: 0, error: execution.error ?? `exit ${execution.exitCode ?? "unknown"}${stderr && scope === "space" ? `: ${stderr}` : ""}` };
        }
        run.durationMs = Math.max(0, Date.now() - hookStartedAt);
        if (ask && run.status === "passed") permitAskIds.push(ask.id);
        runs.push(run);
        audit.push({ ...run, exitCode: execution.exitCode, stdout: scope === "space" ? execution.stdout : "", stderr: scope === "space" ? execution.stderr : "" });
        if (run.status === "blocked" || (run.status === "failed" && (definition.onError === "block" || ask))) {
          blocked = { path, reason: run.error ?? "Blocked by generation hook", askId: run.status === "blocked" ? ask?.id ?? null : null };
          break;
        }
        if (asked) break;
      }

      // As for prompts: a platform hook that let the request through leaves no record in the Space.
      if (runs.some((run) => run.scope === "space" || run.status !== "passed")) void deps.recordTaskRun({ taskRunId, event, userId: ownerUserId, runs: audit, durationMs: Math.max(0, Date.now() - startedAt), blocked })
        .catch((error: unknown) => logger.warn(`[GenerationHooks] failed to record task run ${taskRunId}: ${error instanceof Error ? error.message : String(error)}`));
      return { taskRunId, runs, blocked, asked, permitAskIds: blocked || asked ? [] : permitAskIds };
    },
  };
}
