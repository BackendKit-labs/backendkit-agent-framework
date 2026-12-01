import type { AgentEvent, RunResult, RunToolCall } from '../types';

/** Collects the events of one turn into the `RunResult` that `engine.run` returns. */
export class RunRecorder {
    /** The arguments of a call, kept by the `tool_result` event they belong to. They never travel in the event: no transport sees them. */
    private readonly argsByEvent = new WeakMap<object, Record<string, unknown>>();
    private text = '';
    private readonly toolCalls: RunToolCall[] = [];
    private readonly errors: string[] = [];
    private readonly systemPrompts: string[] = [];
    private budgetExceeded = false;

    /** Keeps the arguments of the call `event` reports, for `RunResult.toolCalls[].args`. Only the recorder reads them. */
    attachArgs(event: AgentEvent, args: Record<string, unknown>): void {
        this.argsByEvent.set(event, args);
    }

    push(event: AgentEvent): void {
        switch (event.type) {
            case 'token': this.text += event.content; break;
            case 'tool_result': {
                const args = this.argsByEvent.get(event);
                this.toolCalls.push({
                    name: event.name, success: event.success,
                    ...(event.agent_id ? { agentId: event.agent_id } : {}),
                    ...(event.error_code ? { errorCode: event.error_code } : {}),
                    ...(event.outcome ? { outcome: event.outcome } : {}),
                    ...(event.preview ? { preview: event.preview } : {}),
                    ...(args ? { args } : {}),
                });
                this.text = ''; // what the agent says is what comes after its last tool call
                break;
            }
            case 'error': this.errors.push(event.message); break;
            case 'system_prompt': this.systemPrompts.push(event.text); break;
            case 'budget_exceeded': this.budgetExceeded = true; break;
            default: break;
        }
    }

    /** An `afterTurn` hook asked for another pass: what was streamed so far is not this pass's answer. */
    startPass(): void {
        this.text = '';
    }

    markBudgetExceeded(): void {
        this.budgetExceeded = true;
    }

    /**
     * `finalAnswer`: the answer the engine settled for the turn (the last pass, after the output guardrails; it may be empty). When
     * given it is `text`, even if empty; when `undefined`, `text` is what the last pass streamed after its last tool call.
     */
    result(aborted: boolean, runId?: string, finalAnswer?: string): RunResult {
        return {
            ...(runId ? { runId } : {}),
            text: (finalAnswer !== undefined ? finalAnswer : this.text).trim(), toolCalls: this.toolCalls, errors: this.errors, aborted,
            budgetExceeded: this.budgetExceeded, systemPrompts: this.systemPrompts,
        };
    }
}
