/**
 * strictguild: a fake Discord guild for bot tests that follows Discord's official API spec and
 * developer docs, rejects what Discord rejects, and tells you when Discord changes.
 */
export {
    FakeDiscordGuild,
    snowflakeAt,
    type FakeGuildOptions,
    type InteractionRecord,
    type MemberChunkMode,
    type RawAuditEntry,
    type RawChannel,
    type RawMember,
    type RawOverwrite,
    type RawRole,
    type RawUser,
    type RawWebhook,
    type RestCall,
    type SentMessage,
} from './fakeDiscordGuild';
export { CHANNEL_OBFUSCATED, OBFUSCATED_CHANNEL_NAME, isObfuscated } from './fake/channelVisibility';
export {
    INITIAL_RESPONSE_DEADLINE_MS,
    INTERACTION_TOKEN_LIFETIME_MS,
    type InteractionFinding,
} from './fake/interactionLedger';
export { IS_COMPONENTS_V2, MAX_COMPONENTS, messageComponentProblems } from './fake/componentRules';
export { type ModalFieldValue } from './fake/modalValues';
export { AUDIT_MERGE_WINDOW_MS, MERGED_AUDIT_EVENTS } from './fake/auditLogMerging';
export {
    DiscordRestContract,
    OFFICIAL_SPEC_PATH,
    loadOfficialSpec,
    type ContractIssue,
    type ContractIssueKind,
} from './spec/restContract';
export {
    findCommandProblems,
    requiredOptionsFirstProblems,
    type CommandDefinition,
    type CommandOptionNode,
    type CommandProblem,
} from './commandChecks';
