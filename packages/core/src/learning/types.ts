import type { ApprovalStore, ApproverDirectory, ApproverKind, ApproverRef, AuditSink, StoredApproval, ToolPolicy } from '../governance/types';
import type { EngineHooks } from '../governance/hooks';
import type { MemoryStoreBackend } from '../agent-memory/types';

export type Severity = 'low' | 'medium' | 'high' | 'critical';

/** One thing that happened to an agent, good or bad. Domain and kind are free text: a vertical names its own. */
export interface Experience {
    id: string;
    /** ISO time. */
    at: string;
    agentId: string;
    /**
     * The tenant it happened in. Experiences, lessons, proposals and rules never cross tenants: what one tenant's
     * agents learn is invisible to another's. No tenant is its own separate space.
     */
    tenantId?: string;
    /** Area of the experience: 'tool', 'policy', 'commit'... */
    domain: string;
    /**
     * What it is about: a tool name, a workflow step. Patterns group by domain + kind + subject + fingerprint, and the share of
     * failures (`rate`) is measured against the calls of the SUBJECT. To judge a context on its own, put the context in the
     * subject: `breakout/trend_flat` and `breakout/trend_up` are judged separately, `breakout` judges both together.
     */
    subject?: string;
    /**
     * The circumstances of the experience, as one label: `trend_flat`, `before_close`. Patterns of the same subject but another
     * context are different patterns, and the share of failures is measured against the calls of the subject IN THAT CONTEXT:
     * `breakout` in `trend_up` and in `trend_flat` are judged apart without making up a subject for each. Without it, nothing
     * changes: the keys, the proposals and the lessons are the ones there always were.
     */
    context?: string;
    /**
     * What tells apart failures of the same kind and subject that have different causes: for a tool, the code or class
     * of its error (`ECONNRESET`, `ERP_PERIOD_CLOSED`). Without it, they are one pattern.
     */
    fingerprint?: string;
    /** What was being attempted. */
    situation: string;
    /** What was done (a tool and a hash of its arguments, a step). */
    action: string;
    outcome: 'success' | 'failure';
    /** Type of failure, open: 'tool_error', 'tool_timeout', 'policy_denied'... */
    kind: string;
    severity: Severity;
    detail?: string;
    /** What is specific to the vertical (files, commit...). */
    meta?: Record<string, unknown>;
}

/** What `record` takes: the id and the time are filled in, and an experience is a failure of medium severity by default. */
export type ExperienceInput =
    Omit<Experience, 'id' | 'at' | 'outcome' | 'severity'> & Partial<Pick<Experience, 'at' | 'outcome' | 'severity'>>;

/** The same kind of failure seen at least `threshold` times. */
export interface LearnedPattern {
    /** `domain:kind:subject`. */
    key: string;
    /** The tenant the pattern belongs to; a pattern never mixes tenants. */
    tenantId?: string;
    domain: string;
    kind: string;
    subject?: string;
    context?: string;
    fingerprint?: string;
    count: number;
    firstSeen: string;
    lastSeen: string;
    /** The highest severity of the group. */
    severity: Severity;
    experienceIds: string[];
    agentIds: string[];
    /** The latest experience's situation and detail. */
    situation: string;
    detail?: string;
    /** The calls of the subject in the window (correct and failed), when the share of failures was measured (SPEC-0019 `rate`). */
    calls?: number;
}

/**
 * What the module remembers of a pattern after its experiences are gone (SPEC-0022). One record per agent and tenant.
 * A lesson lives in its record: it stays while the subject is still being called, and a person can resolve it.
 */
export interface PatternRecord {
    /** `domain:kind:subject[@context][#fingerprint]`. */
    key: string;
    tenantId?: string;
    /** The agent whose view this is. An empty one is the view of all the agents (it feeds the proposals, not the prompts). */
    agentId: string;
    domain: string;
    kind: string;
    subject?: string;
    context?: string;
    fingerprint?: string;
    /** What the first experience of the pattern said: the line of the lesson is written from it, once. */
    situation: string;
    detail?: string;
    severity: Severity;
    /** The failures of the pattern the last time it was confirmed. */
    count: number;
    firstSeen: string;
    lastFailure: string;
    /** `active` is in the prompt (while its subject is still called); `resolved` was closed by a person. */
    state: 'active' | 'resolved';
    /** The sentence in the prompt, written once. A hint from the author of the tool is not stored: it comes from the code. */
    line?: string;
    /** 2: the line was written from structured facts only (SPEC-0051). A line without it is rewritten. */
    lineVersion?: 2;
    resolvedBy?: ApproverRef;
    resolvedAt?: string;
    resolvedReason?: string;
    /** It had been resolved, and it failed again after that. */
    reappeared?: { resolvedAt: string; by: ApproverRef };
}

/** A rule a person approved. `rule` is opaque to core: its meaning is the consumer's. */
export interface ApprovedRule {
    id: string;
    rule: unknown;
    /** The tenant it was learned in. `learning.policy` applies it only to calls of that tenant. */
    tenantId?: string;
    approvedBy: ApproverRef;
    /** ISO time. */
    approvedAt: string;
    /** Why it was proposed: the repetitions it came from. */
    source: string;
    reason?: string;
}

export interface RuleStore {
    add(rule: ApprovedRule): Promise<void>;
    list(): Promise<ApprovedRule[]>;
    /** Removes a rule; false when it did not exist. */
    remove(id: string): Promise<boolean>;
}

/** A lesson a person wrote: no threshold, no inference. */
export interface TaughtLesson {
    id: string;
    text: string;
    /** Only this agent gets it. Without it, every agent of the tenant does. */
    agentId?: string;
    tenantId?: string;
    /** Only an agent that has at least one of these tools in the turn gets it. */
    tools?: string[];
    /** The unit it belongs to in the prompt: a tool name, or `general`. Default: the first of `tools`, else `general`. */
    unit?: string;
    /** Who taught it. */
    by: ApproverRef;
    /** ISO time. */
    at: string;
}

export interface LessonStore {
    add(lesson: TaughtLesson): Promise<void>;
    list(): Promise<TaughtLesson[]>;
    /** Removes a lesson; false when it did not exist. */
    remove(id: string): Promise<boolean>;
}

/** A unit of lessons: the knowledge of one tool (or of nothing in particular) that the agents carry in their prompt. */
export interface LessonUnitInfo {
    name: string;
    tenantId?: string;
    taught: number;
    /** Lessons learned from patterns, for the agents of the tenant. */
    learned: number;
}

/** What `teach` takes. */
export interface TeachInput {
    /** What the agent should know, in a sentence or two. Sanitized and capped when it joins the prompt. */
    text: string;
    agentId?: string;
    tenantId?: string;
    tools?: string[];
    unit?: string;
    /** Teaching the same `id` again replaces the lesson. Letters, digits, `_` and `-`. */
    id?: string;
}

/**
 * What a tool may see of the rules a person approved: a read-only view of one tenant's rules. It has no way to approve, teach
 * or add anything, on purpose: whoever holds the `Learning` object itself could claim to be a person.
 */
export interface LearnedRulesView {
    /** Every approved rule of the tenant. */
    list(): Promise<ApprovedRule[]>;
    /** The approved rules of the tenant that satisfy `guard`, typed: how a tool picks out the rules of its own kind. */
    where<T>(guard: (rule: unknown) => rule is T): Promise<Array<{ id: string; rule: T; approvedAt: string; approvedBy: ApproverRef }>>;
}

/** What `trackOutcome` takes: something that happened to an agent, good or bad, in a line. */
export interface OutcomeInput {
    agentId: string;
    tenantId?: string;
    domain: string;
    /** What it is about. Required: it is what a success is counted against. */
    subject: string;
    /** The circumstances (see `Experience.context`): successes and failures are compared within the same one. */
    context?: string;
    ok: boolean;
    /** The kind of failure (ignored when `ok`). Default `failure`. */
    kind?: string;
    severity?: Severity;
    /** The advice, for a failure: it ends up in the lesson. */
    detail?: string;
    situation?: string;
    action?: string;
    meta?: Record<string, unknown>;
    at?: string;
}

/** What `addRule` takes: a rule a person writes, without waiting for a pattern. */
export interface AddRuleInput {
    /** A `ToolRule` (checked), or any rule of a vertical (opaque). */
    rule: unknown;
    tenantId?: string;
    reason?: string;
}

/** The rule `learning.policy` enforces: calls to `tool` ask (or are denied). */
export interface ToolRule {
    tool: string;
    effect: 'ask' | 'deny';
    reason: string;
}

export interface LearningOptions {
    /**
     * Keep everything under this directory, with the file names `agent-coding` has always used: `experiences.json`, `counters.json`,
     * `proposals/`, `rules.json` and `lessons.json`. A store passed explicitly replaces its file. Without `dir` (and without the
     * stores) nothing touches the disk.
     */
    dir?: string;
    /** Where the experiences are kept. Default: in memory, so an engine without configuration touches no file. */
    store?: MemoryStoreBackend;
    /** Where the proposed rules wait for a decision. Default: in memory. */
    approvals?: ApprovalStore;
    /** Where the approved rules live. Default: in memory. */
    rules?: RuleStore;
    /** Repetitions that make a pattern: it becomes a lesson and a proposed rule. Default 3. */
    threshold?: number;
    /**
     * How far back a failure counts, in days. An older one is ignored by patterns, lessons and proposals (it stays in the
     * store until the cap drops it). Default 30.
     */
    window?: { days: number };
    /**
     * A learned lesson stays while its subject is still being called (SPEC-0022): the failures that made it leave the window
     * because the lesson works, and a lesson that left with them would let the mistake come back. It leaves when the subject has
     * had no calls (and no failures) for this many days, or when a person resolves it. Default: the window. A pattern without a
     * subject (a signal of a vertical, which has no calls to count) leaves with its window.
     */
    quietAfterDays?: number;
    /**
     * A pattern of a tool that has many correct calls also needs to be a big enough share of its calls: three failures among
     * a thousand calls is noise. Default `{ minFailureRate: 0.05, minCalls: 20 }`; `false` counts failures only. With fewer
     * than `minCalls` calls in the window, or for subjects whose successes are not counted, only the count decides.
     * The share is that of the subject (see `Experience.subject`). It decides when a pattern ENTERS: once in, it stays while its
     * failures stay in the window, so a lesson that works (and fills the subject with correct calls) does not remove itself.
     */
    rate?: { minFailureRate: number; minCalls: number } | false;
    /** Where the daily counters of correct calls live. Default: in memory. */
    counters?: MemoryStoreBackend;
    /** The clock. Default: the system's. It decides what is inside the window. */
    now?: () => Date;
    /**
     * Whose time an experience carries. `'event'` (default): the one of the audit event (the real clock of the engine) or the
     * real time of the call to `record`. `'clock'`: the one of `now`, for the experiences from the audit sink AND for `record`,
     * and for the day of the counters. It is how a simulation or a backtest runs in simulated time: with `now` driving a
     * simulated clock, the window, the counters and the experiences all agree.
     */
    stamp?: 'event' | 'clock';
    /**
     * Repetitions that make a pattern, per kind of experience (it gets the latest of the group). Overrides `threshold`:
     * for example, a critical failure may need one, and a minor one three.
     */
    thresholdFor?: (experience: Experience) => number;
    /** Most experiences kept; the oldest are dropped. Default 1000. */
    maxExperiences?: number;
    /** `maxChars` of the whole text, `maxLessons` learned lessons in total, `maxPerUnit` learned lessons of one unit (default 3). */
    lessons?: { maxChars?: number; maxLessons?: number; maxPerUnit?: number };
    /**
     * What rule a pattern proposes. Return `undefined` for none (the pattern stays a lesson). Default: for a tool
     * that fails, `{ tool, effect: 'ask' }`.
     */
    ruleFor?: (pattern: LearnedPattern) => unknown | undefined;
    /** Where the lessons people teach live. Default: in memory. */
    lessonStore?: LessonStore;
    /**
     * Who may approve a proposed rule, teach a lesson or add a rule. Default `['human']`: nothing an agent learns, and
     * nothing it is taught on its own, applies without a person.
     */
    approverKinds?: ApproverKind[];
    /**
     * Who the people acting on what the agents learn are (SPEC-0051): `teach`, `approve`, `reject`, `resolve`, `addRule`, `retire`,
     * `forget` and `importUnit` look the actor up here, and the roles come from the directory, never from what the caller says in `by`.
     * Without it only `approverKinds` is checked.
     */
    approverDirectory?: ApproverDirectory;
    /**
     * The roles that make someone responsible for an agent (one of them is needed), or a function of the agent and tenant the action
     * is about (for example `({ agentId }) => ['owner:' + agentId]`). Needs `approverDirectory`.
     */
    ownerRoles?: string[] | ((scope: { agentId?: string; tenantId?: string }) => string[]);
    /** Where every action of a person on the learning is recorded, allowed or refused: who, with which role, on what, when. */
    audit?: AuditSink;
}

export interface Learning {
    /**
     * Derives experiences from the audit events of tool calls. Pass it as `audit` to the engine, or pass the whole
     * object as the `learning` option of `createBaseEngine`, which wires sink, hooks and policy.
     */
    readonly sink: AuditSink;
    /** Adds the lessons of the agent to its system prompt. Pass it in `hooks`. */
    readonly hooks: EngineHooks;
    /** Enforces the approved tool rules. Pass it as `policy` (or combine it with yours). */
    readonly policy: ToolPolicy;
    readonly rules: RuleStore;
    /** Records an experience of a vertical: a QA verdict, user feedback... */
    record(input: ExperienceInput): Promise<Experience>;
    /**
     * The short way to `record` what happened to an agent: `{ ok: true }` counts a success against the subject, `{ ok: false }`
     * records a failure. A success without a subject is refused, because it would never be counted.
     */
    trackOutcome(input: OutcomeInput): Promise<Experience>;
    /** Without `tenantId` in the filter, every tenant's are returned (an operator's view). */
    experiences(filter?: { agentId?: string; domain?: string; tenantId?: string }): Promise<Experience[]>;
    patterns(filter?: { agentId?: string; tenantId?: string }): Promise<LearnedPattern[]>;
    /**
     * The lessons text of an agent within a tenant (or within no tenant), or `undefined` when it has learned
     * nothing yet. The text of a lesson does not change once written, so the system prompt stays cacheable.
     */
    lessonsFor(agentId: string, tenantId?: string, availableTools?: string[]): Promise<string | undefined>;
    /**
     * Teaches an agent something specific, without waiting for it to fail three times: a lesson in its prompt from now
     * on. Only whoever `approverKinds` allows may teach (default: a person). Sanitized and capped when it joins the
     * prompt, never expires, and stays inside its tenant. Rejects an empty text or one over 500 characters.
     */
    teach(input: TeachInput, by: ApproverRef): Promise<TaughtLesson>;
    /** The lessons people taught. Without `tenantId`, every tenant's. */
    taught(filter?: { agentId?: string; tenantId?: string }): Promise<TaughtLesson[]>;
    /** Withdraws a taught lesson. */
    forget(lessonId: string, by?: ApproverRef): Promise<boolean>;
    /**
     * A person says a learned pattern is solved (SPEC-0022): its lesson leaves the prompts of every agent of the tenant, and the
     * record stays, so that if it fails again after this the record says it came back. Only whoever `approverKinds` allows (a
     * person by default): an agent does not close its own lessons. Throws when the tenant has no such pattern.
     */
    resolve(patternKey: string, by: ApproverRef, options?: { tenantId?: string; reason?: string }): Promise<void>;
    /** What is remembered of each pattern, per agent: its state, its line and its dates. */
    records(filter?: { agentId?: string; tenantId?: string; state?: PatternRecord['state'] }): Promise<PatternRecord[]>;
    /**
     * Adds a rule without waiting for a pattern to propose it: validated (a `ToolRule` must name its tool and an effect),
     * attributed to a person and stored with the rules that came from proposals.
     */
    addRule(input: AddRuleInput, by: ApproverRef): Promise<ApprovedRule>;
    /** Proposed rules still waiting for a decision (or those with `status`). Without `tenantId`, every tenant's. */
    proposals(filter?: { status?: StoredApproval['status']; tenantId?: string }): Promise<StoredApproval[]>;
    approve(id: string, by: ApproverRef, reason?: string): Promise<ApprovedRule>;
    reject(id: string, by: ApproverRef, reason?: string): Promise<void>;
    /** Withdraws an approved rule. */
    retire(ruleId: string, by?: ApproverRef): Promise<boolean>;
    /**
     * A read-only view of the approved rules of a tenant (or of no tenant). `createBaseEngine` hands it to the tools of an engine that
     * has `learning`, under `LEARNED_RULES_SERVICE`; read it with `learnedRules(ctx, guard)`.
     */
    rulesView(tenantId?: string): LearnedRulesView;
    /**
     * What the author of the code knows to do about a failure, written in code: the only advice that reaches a lesson (SPEC-0051).
     * For a tool, by the code of its error (`*` for any); `createBaseEngine` registers the `errorHints` of the tools it gets. For a
     * vertical's process, by its subject (or its domain, when its experiences carry no subject), keyed by the code (`fingerprint`),
     * the kind of failure or `*`. What an experience carries in
     * `detail` or `situation` stays in the records and the audit, never in a prompt.
     */
    registerHints(subject: string, hints: Record<string, string>): void;
    /** The units the agents have lessons for: a tool, or `general`. */
    units(filter?: { tenantId?: string }): Promise<LessonUnitInfo[]>;
    /**
     * One unit as markdown a person can write and review in git: a front matter, the lessons taught (the part that an
     * import reads) and the lessons learned (generated, ignored on import).
     */
    exportUnit(unit: string, scope?: { tenantId?: string; agentId?: string }): Promise<string>;
    /**
     * Reads the `## Taught` lessons of a unit's markdown and teaches them, with an id that depends on their text, so
     * importing the same file twice changes nothing. With `replace`, the taught lessons of that unit that are not in the
     * file are forgotten. Only whoever `approverKinds` allows. The file is imported whole or not at all. **The front matter
     * decides which tenant gets the lessons**; a product with tenants passes `tenantId` to say it itself and ignore the file's.
     */
    importUnit(markdown: string, by: ApproverRef, options?: { replace?: boolean; tenantId?: string }): Promise<TaughtLesson[]>;
    /** Writes the counters of correct calls now (they are written every few seconds, and at most once the engine stops). */
    flush(): Promise<void>;
}
