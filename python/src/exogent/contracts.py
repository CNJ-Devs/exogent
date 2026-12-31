"""Serializable Layer 0 values keep their JSON property names across runtimes."""

from typing import Literal, TypedDict, Union, get_args

CLIENT_INFO = {"name": "exogent", "version": "0.2.0"}

ExecutionMode = Literal["oneshot", "session", "auto"]
TrustProfile = Literal["host-workspace", "external-sandbox", "isolated-app"]
ErrorCode = Literal[
    "needs_auth", "quota_exhausted", "session_gone", "permission_denied", "model_unsupported",
    "context_overflow", "transient_network", "unsupported_capability", "process_failed",
    "protocol_error", "cancelled",
]
EXECUTION_MODES = get_args(ExecutionMode)
TRUST_PROFILES = get_args(TrustProfile)
ERROR_CODES = get_args(ErrorCode)
PermissionDecision = Literal["allow_once", "allow_session", "deny"]


class AdapterCapabilities(TypedDict):
    oneshot: bool
    session: bool
    midTurnSteer: bool
    interactivePermission: bool
    nativeCancel: bool
    outputSchema: bool
    ephemeral: bool
    supportedEfforts: list[str]


class SessionIdentity(TypedDict):
    agent: str
    transport: str
    nativeSessionId: str


class ProcessIdentity(TypedDict):
    pid: int
    startedAt: str


class TransientHandle(ProcessIdentity):
    sessionId: str
    adapter: str
    mode: Literal["oneshot", "session"]
    cwd: str


class _Capabilities(TypedDict):
    capabilities: AdapterCapabilities


class SessionDescriptor(_Capabilities, total=False):
    identity: SessionIdentity
    process: ProcessIdentity
    handle: TransientHandle


class _Stdio(TypedDict):
    name: str
    type: Literal["stdio"]
    command: str


class StdioServer(_Stdio, total=False):
    args: list[str]
    env: dict[str, str]


class _Http(TypedDict):
    name: str
    type: Literal["http"]
    url: str


class HttpServer(_Http, total=False):
    headers: dict[str, str]


class _Options(TypedDict):
    executionMode: ExecutionMode
    trustProfile: TrustProfile


class SessionOptions(_Options, total=False):
    attachMcpServers: list[Union[StdioServer, HttpServer]]


class _Turn(TypedDict):
    turnId: str
    prompt: str


class TurnInput(_Turn, total=False):
    effort: str
    outputSchema: dict
    ephemeral: bool


class ErrorPayload(TypedDict):
    code: ErrorCode
    message: str
    retryable: bool


class UsageMetrics(TypedDict, total=False):
    inputTokens: int
    cachedInputTokens: int
    outputTokens: int
    reasoningTokens: int
    durationMs: float
    ttftMs: float


class _Event(TypedDict):
    turnId: str


class TurnStarted(_Event):
    type: Literal["turn_started"]


class OutputDelta(_Event):
    type: Literal["output_delta"]
    delta: str


class _Tool(_Event):
    type: Literal["tool_event"]
    toolCallId: str
    toolName: str
    phase: Literal["started", "completed", "failed"]


class ToolEvent(_Tool, total=False):
    detail: str


class PermissionRequest(_Event):
    type: Literal["permission_request"]
    requestId: str
    toolName: str
    description: str


class Progress(_Event):
    type: Literal["progress"]
    message: str


class _Completed(_Event):
    type: Literal["turn_completed"]


class TurnCompleted(_Completed, total=False):
    output: str
    usage: UsageMetrics


class TurnError(_Event):
    type: Literal["error"]
    error: ErrorPayload


AgentEvent = Union[TurnStarted, OutputDelta, ToolEvent, PermissionRequest, Progress, TurnCompleted, TurnError]
