export { PROTOCOL_VERSION, encodeProtocolVersion } from './version';

export {
  randomBytes,
  generateX25519KeyPair,
  x25519PublicKeyFrom,
  generateEd25519KeyPair,
  ed25519Sign,
  ed25519Verify,
  hexToBytes,
  bytesToHex,
  X25519_KEY_LENGTH,
  ED25519_KEY_LENGTH,
  type X25519KeyPair,
  type Ed25519KeyPair,
} from './crypto/primitives';

export { HandshakeState, type HandshakeStateOptions, type HandshakeWriteResult, type HandshakeReadResult } from './crypto/noise/handshake-state';
export { CipherState } from './crypto/noise/cipher-state';
export { KK_PATTERN, IKPSK0_PATTERN, type NoisePattern, type NoiseToken } from './crypto/noise/patterns';
export { createKKHandshake, type KKHandshakeOptions } from './crypto/noise/kk';
export {
  createPairingInitiatorHandshake,
  createPairingResponderHandshake,
  type PairingInitiatorOptions,
  type PairingResponderOptions,
} from './crypto/pairing-handshake';

export {
  SecretstreamState,
  deriveSecretstreamPair,
  FrameTag,
  type SecretstreamDirectionPair,
} from './crypto/secretstream';

export { deriveShortAuthenticationString, type ShortAuthenticationString } from './crypto/sas';
export { deriveSessionSlotId, derivePairingSlotId } from './crypto/slot';

export type { JsonValue, BridgeMessage, HeartbeatMessage, CapabilityRequestMessage, CapabilityResponseMessage, CapabilityErrorCode, EventMessage } from './wire/messages';
export {
  encodeMessage,
  encodeMessageFailure,
  decodeMessage,
  UnsupportedVerbError,
  isUnsupportedVerbError,
  UNSUPPORTED_VERB_ERROR_CODE,
  RESPONSE_TOO_LARGE_ERROR_CODE,
  UNKNOWN_PROJECT_ERROR_CODE,
  UNKNOWN_SESSION_ERROR_CODE,
  COMMAND_TERMINAL_LIMIT_ERROR_CODE,
  NOT_COMMAND_TERMINAL_ERROR_CODE,
  AGENT_UNAVAILABLE_ERROR_CODE,
  COMMAND_TERMINAL_START_FAILED_ERROR_CODE,
  CONVERSATION_GONE_ERROR_CODE,
  CONVERSATION_OPEN_ERROR_CODE,
  ATTACHMENT_TOO_LARGE_ERROR_CODE,
  UPLOAD_OUT_OF_ORDER_ERROR_CODE,
  UNKNOWN_UPLOAD_ERROR_CODE,
  UPLOAD_INCOMPLETE_ERROR_CODE,
  UPLOAD_LIMIT_ERROR_CODE,
  UPLOAD_NEEDS_LIVE_SESSION_ERROR_CODE,
  UPLOAD_NOT_ON_HOST_ERROR_CODE,
  NOT_GRANTED_ERROR_CODE,
  UNSAVED_WORK_ERROR_CODE,
  SESSION_STARTING_ERROR_CODE,
  MAX_FRAME_LENGTH,
  MAX_DECODED_LENGTH,
  COMPRESSION_THRESHOLD,
} from './wire/framing';
export { isJsonValue, isRecord } from './wire/json-value';
export { base64UrlEncode, base64UrlDecode } from './wire/base64url';
export { SessionFrameKind, wrapSessionFrame, unwrapSessionFrame } from './wire/session-frame';

export {
  parseCapabilityRequestPayload,
  parseReadStreamResponsePayload,
  parseReadBoardResponsePayload,
  parseReadDiffResponsePayload,
  parsePullRequestChecksResponsePayload,
  parseSendPullRequestProblemsResponsePayload,
  PULL_REQUEST_CHECK_STATUSES,
  PULL_REQUEST_CHECKS_SHARED_READ_MS,
  PULL_REQUEST_CHECKS_POLL_MS,
  PULL_REQUEST_CHECKS_TIMEOUT_MS,
  PULL_REQUEST_PROBLEMS_TIMEOUT_MS,
  parseTranscriptWindowResponsePayload,
  parseRegisterPushRequestPayload,
  parseStartSessionResponsePayload,
  parsePauseSessionResponsePayload,
  parseUnsavedWorkRefusalPayload,
  parseCommandTerminalStartResponsePayload,
  parseCommandTerminalEarlierResponsePayload,
  parseUploadAttachmentBeginResponsePayload,
  parseUploadAttachmentPieceResponsePayload,
  parseUploadAttachmentStatusResponsePayload,
  parseUploadAttachmentFinishResponsePayload,
  UPLOAD_ATTACHMENT_MAX_BYTES,
  UPLOAD_PIECE_MAX_BYTES,
  UPLOAD_IDS_PER_REQUEST_MAX,
  isReadStreamSessionStatusWire,
  type CapabilityRequestPayloadMap,
  type CapabilityResponsePayloadMap,
  type ReadStreamRequestPayload,
  type ReadStreamResponsePayload,
  type ReadStreamSessionStatusWire,
  type TranscriptWindowResponsePayload,
  type ReadBoardRequestPayload,
  type ReadBoardView,
  type ReadBoardProjectSummary,
  type ReadBoardProjectGroup,
  type ReadBoardProjectBoard,
  type ReadBoardProjectListResponsePayload,
  type ReadBoardSnapshotResponsePayload,
  type ReadBoardArchivedResponsePayload,
  type ReadBoardResponsePayload,
  type ReadDiffScope,
  type ReadDiffRequestPayload,
  type ReadDiffResponsePayload,
  type PullRequestCheckStatusWire,
  type PullRequestCheckWire,
  type PullRequestChecksWire,
  type PullRequestChecksResponsePayload,
  type SendUserMessageRequestPayload,
  type SendUserMessageResponsePayload,
  type SendPullRequestProblemsRequestPayload,
  type SendPullRequestProblemsResponsePayload,
  type MoveTaskRequestPayload,
  type MoveTaskResponsePayload,
  type UnsavedWorkRefusalPayload,
  type AnswerPermissionPromptRequestPayload,
  type AnswerPermissionPromptResponsePayload,
  type InteractiveTerminalRequestPayload,
  type InteractiveTerminalResponsePayload,
  type BoardToolRequestPayload,
  type BoardToolResponsePayload,
  type RegisterPushRequestPayload,
  type RegisterPushResponsePayload,
  type StartSessionRequestPayload,
  type StartSessionResponsePayload,
  type StartSessionOutcome,
  PRIORITY_FALLBACK_COLOR,
  type PriorityLevelWire,
  type PauseSessionRequestPayload,
  type PauseSessionResponsePayload,
  type CommandTerminalRequestPayload,
  type CommandTerminalStartResponsePayload,
  type CommandTerminalStopResponsePayload,
  type CommandTerminalEarlierConversationWire,
  type CommandTerminalEarlierResponsePayload,
  type CommandTerminalResponsePayload,
  type UploadAttachmentRequestPayload,
  type UploadAttachmentBeginResponsePayload,
  type UploadAttachmentPieceResponsePayload,
  type UploadAttachmentStatusResponsePayload,
  type UploadAttachmentFinishResponsePayload,
  type UploadAttachmentDiscardResponsePayload,
  type UploadAttachmentPasteResponsePayload,
  type UploadAttachmentResponsePayload,
} from './wire/payloads';

export {
  PUSH_CATEGORIES,
  isPushCategory,
  PUSH_SESSION_KINDS,
  isPushSessionKind,
  parsePushEnvelopePlaintext,
  parsePushClearEntries,
  sealPushEnvelope,
  openPushEnvelope,
  PUSH_ENVELOPE_MAX_AGE_MS,
  PUSH_ENVELOPE_MAX_FUTURE_SKEW_MS,
  type PushCategory,
  type PushSessionKind,
  type PushEnvelopePlaintext,
  type PushClearEntry,
} from './crypto/push-envelope';

export {
  PUSH_ENVELOPE_DATA_KEY,
  PUSH_CLEAR_DATA_KEY,
  parsePushClearPlaintext,
  sealPushClear,
  openPushClear,
  sealedPushBlobLength,
  type PushClearPlaintext,
} from './crypto/push-clear';

export {
  PAIRING_URI_SCHEME,
  encodePairingQrPayload,
  decodePairingQrPayload,
  type PairingQrPayload,
} from './pairing/qr';

export { sealPairingConfirm, openPairingConfirm } from './pairing/confirm';

export { MAX_RELAY_ADDRESS_LENGTH, isSecureRelayAddress } from './pairing/relay-address';

export {
  signRosterEntry,
  verifyRosterEntry,
  encodeRosterEntryForSigning,
  isRosterEntryExpired,
  findRosterDevice,
  rosterDeviceCapabilitySet,
  capabilitySetToRosterCapabilities,
  type RosterDeviceEntry,
  type DeviceRoster,
} from './roster/roster';

export { formatKeyFingerprint } from './roster/fingerprint';

export {
  CAPABILITY_VERBS,
  isCapabilityVerb,
  capabilitySetFromArray,
  capabilitySetToArray,
  type CapabilityVerb,
  type CapabilitySet,
} from './capabilities/verbs';

export {
  MOBILE_VIEW_VERBS,
  MOBILE_CONTROL_VERBS,
  capabilitiesForLevel,
  sameVerbSet,
  levelForCapabilities,
  type MobileAccessLevel,
} from './capabilities/levels';

export {
  BOARD_TOOL_READ_NAMES,
  BOARD_TOOL_WRITE_NAMES,
  isBoardToolReadName,
  isBoardToolWriteName,
  type BoardToolReadName,
  type BoardToolWriteName,
  type BoardToolName,
} from './capabilities/board-tools';

export {
  parseTaskReportWire,
  type TaskReportWire,
  type TaskReportRouteColumnWire,
  type TaskReportVisitWire,
  type TaskReportCommitWire,
  type TaskReportChangesWire,
  type TaskReportChangesEmptyReasonWire,
  type TaskReportSummaryStateWire,
} from './capabilities/task-report';

export {
  isBridgeEvent,
  parseActivityEventPayload,
  type BridgeEvent,
  type TranscriptEvent,
  type ActivityEvent,
  type ActivityEventPayload,
  type TerminalEvent,
  type TerminalResizeEvent,
  type BoardEvent,
  type BoardEventPayload,
  type DiffEvent,
} from './events/event';

export {
  parseTranscriptEntriesWire,
  parseTranscriptEventPayload,
  type TranscriptEventPayload,
  type TranscriptUpsertWire,
  isActivityStateWire,
  isActivityReasonWire,
  parseActivityReasonWire,
  PERMISSION_WAIT_KINDS,
  isPermissionWaitKindWire,
  parseSessionUsageWire,
  parseSessionSummaryWire,
  parseSessionEventWire,
  parseTerminalDimensionsWire,
  parseBoardColumnWire,
  parseBoardTaskWire,
  parseCommandTerminalWire,
  parseBoardTaskWorkflowWire,
  parseBoardTaskQueuePlaceWire,
  parseBoardTaskArtifactsWire,
  BOARD_TASK_ARTIFACTS_WIRE_MAX,
  BOARD_TASK_ARTIFACT_URL_WIRE_MAX_LENGTH,
  parseBoardTaskIssueLinksWire,
  BOARD_TASK_ISSUE_LINKS_WIRE_MAX,
  BOARD_TASK_ISSUE_LINK_URL_WIRE_MAX_LENGTH,
  PAUSED_BY_WIRE_VALUES,
  parseBacklogItemWire,
  parseDiffFileListWire,
  parseDiffFileContentWire,
  isTodoRole,
  isDoneRole,
  BOARD_COLUMN_ROLES,
  type TranscriptBlockWire,
  type TranscriptEntryWire,
  type TranscriptTurnUsageWire,
  type TranscriptSystemSubtypeWire,
  type ActivityStateWire,
  type ActivityReasonWire,
  type PermissionWaitKindWire,
  type SessionUsageWire,
  type SessionSummaryWire,
  type SessionEventWire,
  type TerminalDimensionsWire,
  type BoardColumnWire,
  type BoardColumnRoleWire,
  type BoardTaskWire,
  type PausedByWire,
  type CommandTerminalWire,
  type BoardTaskWorkflowWire,
  type BoardTaskQueuePlaceWire,
  type BoardTaskArtifactWire,
  type BoardTaskIssueLinkWire,
  type BacklogItemWire,
  type DiffFileStatusWire,
  type DiffFileWire,
  type DiffFileListWire,
  type DiffFileContentWire,
} from './events/payloads';

export type { Transport, TransportState, Unsubscribe } from './transport/transport';
