export { ObsidianRAGProvider } from './rag/ObsidianRAGProvider';
export type { ObsidianRAGOptions, Embedder } from './rag/ObsidianRAGProvider';

export { OllamaEmbedder, OLLAMA_EMBED_DEFAULT_HOST, OLLAMA_EMBED_DEFAULT_MODEL } from './rag/OllamaEmbedder';
export type { OllamaEmbedderOptions } from './rag/OllamaEmbedder';

export { VectorStore } from './rag/VectorStore';
export type { VectorChunk, SearchResult } from './rag/VectorStore';

export { VaultIndexer } from './rag/VaultIndexer';
export type { IndexerOptions, RawChunk } from './rag/VaultIndexer';

export { VaultWriter } from './rag/VaultWriter';
export type { VaultWriterOptions, WriteNoteParams } from './rag/VaultWriter';

export { SimpleEmbedder } from './rag/SimpleEmbedder';

// ── Enterprise profiles ───────────────────────────────────────────────────────

export {
    GENERAL_PROFILE,
    SUPPORT_PROFILE,
    HR_PROFILE,
    SALES_PROFILE,
    FINANCE_PROFILE,
    OPS_PROFILE,
    ALL_ENTERPRISE_PROFILES,
    ENTERPRISE_TOOLS,
    VAULT_FOLDERS,
} from './profiles';

// ── Compliance gates of a flow (the flow runs in core: runFlow) ───────────────

export { ComplianceGate, ComplianceGateError, complianceGate } from './flow';
export type {
    GateCriterion,
    GateLogEvent,
    GateLogEntry,
    GateRecord,
    ComplianceGateOptions,
    ComplianceGateHookOptions,
    GateOutcomeRecorder,
} from './flow';

// ── Policies-in-vault ─────────────────────────────────────────────────────────

export { PolicySeeder } from './policies';
export type { PolicySeederOptions } from './policies';

// ── Events (broker + reconciliation) ─────────────────────────────────────────

export { EventPublisher, ReconciliationSweeper } from './events';
export type {
    QueueLike,
    EventPublisherOptions,
    ReconciliationSweeperOptions,
    EventEnvelope,
    EventSchema,
    PublishOptions,
    OrphanedEvent,
    ReconciliationReport,
} from './events';

// ── Integrations ──────────────────────────────────────────────────────────────

export { createN8nTriggerTool } from './integrations';
export type { N8nTriggerOptions } from './integrations';

// ── Learning (what each gate teaches) ────────────────────────────────────────

export { ENTERPRISE_DOMAINS, SEVERITY_THRESHOLD } from './learning/domains';
export type { EnterpriseDomain, FailureTypeDefinition } from './learning/domains';
export { EnterpriseLearning, VaultRuleStore } from './learning';
export type { EnterpriseLearningOptions, RuleOutcomes } from './learning';

// ── Factory ───────────────────────────────────────────────────────────────────

export { createEnterpriseSetup } from './factory';
export type { EnterpriseSetupOptions, EnterpriseSetup } from './factory';
