import type { Transport } from '../transport/Transport';
import type { ToolApprovalDecision, ToolDefinition } from '../types';

export interface ApprovalGateOptions {
    onToolApproval?: (toolName: string, agentId: string, argsPreview: string) => Promise<ToolApprovalDecision>;
    transport: Transport;
    /** Let a tool that may change something run when nobody can be asked. See `AgentEngineOptions.allowUngovernedTools`. */
    allowUngovernedTools?: boolean;
}

export class ApprovalGate {
    private disabled = false;

    constructor(private readonly opts: ApprovalGateOptions) {}

    /**
     * Determines whether a tool call may proceed.
     *
     * Returns 'run' if the tool should execute, 'rejected' if the user blocked it.
     * Emits tool_approval_request events and invokes the onToolApproval callback
     * when required. Mutates the disabled flag on 'approve_all'.
     */
    async check(
        call: { name: string; args: string },
        agentId: string,
        /** What the sandbox policy says about this tool. Absent: the built-in list of tools that ask applies. */
        sandbox?: 'none' | 'ask',
        /**
         * The facts the tool declares (ADR-0009): anything but `readOnly: true` or `ownState: true` asks, and "approve all" covers it;
         * `destructive` and `alwaysAsk` ask even after "approve all".
         */
        tool?: Pick<ToolDefinition, 'readOnly' | 'destructive' | 'alwaysAsk' | 'ownState'>,
    ): Promise<'run' | 'rejected' | 'no-approver' | 'ungoverned'> {
        // The policy wants a human and there is none: refuse. Never "run because nobody can be asked".
        // Not even disableToolApproval() lifts this: without an approver that flag can only come from code,
        // never from a person choosing "approve all".
        if (sandbox === 'ask' && !this.opts.onToolApproval) return 'no-approver';
        if (!this.opts.onToolApproval) {
            // A sandbox policy in charge decided this tool needs nobody (its `ask` was refused above).
            if (sandbox !== undefined) return 'run';
            // No policy, no approver, no sandbox: only what declares it changes nothing runs (ADR-0009: a tool that declares
            // nothing may change something). An ask with nobody to answer it is a refusal, as everywhere else; it used to run.
            // A call the tool flags with `alwaysAsk` needs a person, and there is none: refused, even for a read or own state.
            if ((tool?.readOnly === true || tool?.ownState === true) && tool.destructive !== true && !this.requiresAlwaysAsk(call, tool)) return 'run';   // own state: SPEC-0049
            return this.opts.allowUngovernedTools === true ? 'run' : 'ungoverned';
        }

        const preview = call.args.slice(0, 200);

        // Irreversible from outside: only a person decides, every time ("approve all" never covers it).
        if (tool?.destructive === true || this.requiresAlwaysAsk(call, tool)) {
            this.opts.transport.emit({
                type: 'tool_approval_request',
                tool_name: call.name,
                agent_id: agentId,
                args_preview: preview,
            });
            const decision = await this.opts.onToolApproval(call.name, agentId, preview);
            return approves(decision) ? 'run' : 'rejected';
        }

        // With a sandbox policy in charge, it alone decides which tools ask. Without one, what the tool declares does: a
        // tool that does not declare `readOnly: true` may change something, so it asks (ADR-0009). It used to ask only for
        // `readOnly: false`, so a tool that declared nothing ran without anyone being asked.
        const asks = sandbox !== undefined ? sandbox === 'ask' : tool?.readOnly !== true && tool?.ownState !== true;
        if (!this.disabled && asks) {
            this.opts.transport.emit({
                type: 'tool_approval_request',
                tool_name: call.name,
                agent_id: agentId,
                args_preview: preview,
            });
            const decision = await this.opts.onToolApproval(call.name, agentId, preview);
            if (decision === 'approve_all') this.disabled = true;
            return approves(decision) ? 'run' : 'rejected';
        }

        return 'run';
    }

    disable(): void { this.disabled = true; }
    enable(): void  { this.disabled = false; }

    private requiresAlwaysAsk(call: { name: string; args: string }, tool?: Pick<ToolDefinition, 'alwaysAsk'>): boolean {
        if (!tool?.alwaysAsk) return false;
        try {
            const args = JSON.parse(call.args) as unknown;
            return typeof args !== 'object' || args === null || tool.alwaysAsk(args as Record<string, unknown>) !== false;
        } catch {
            // A check that cannot be made asks (ADR-0010): unreadable arguments, or an alwaysAsk that throws.
            return true;
        }
    }
}

/** Only an explicit approval approves (ADR-0010): `undefined`, an unknown value or a typo rejects. */
function approves(decision: unknown): boolean {
    return decision === 'approve' || decision === 'approve_all';
}
