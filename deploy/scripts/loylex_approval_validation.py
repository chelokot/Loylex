from collections import deque
import hashlib
import json
import re
import threading
import time
import uuid
from typing import Any

from loylex_approval_host import ApprovalError, T3Transport, encoded, secret, t3_read, t3_write, t3_endpoint
from loylex_direct_access import ARTEM_ID, OPERATOR_ID


KITKAT_ORIGIN_SHA256 = "6ee475fbe0a6f34d1e44983f48fb62614af396281e0f40cd63faea67274e14ea"
KITKAT_PAIR_UNTIL = 1798561914


def check_kitkat_origin(origin: str) -> None:
    if hashlib.sha256(origin.encode()).hexdigest() != KITKAT_ORIGIN_SHA256:
        raise ApprovalError("Expected the approved kitkat-pc origin")


def t3_approver(machine: str) -> int:
    return ARTEM_ID if machine == "artem" else OPERATOR_ID


# T3 operation policy. No new installation paths are required on existing hosts.
IDENTIFIER = re.compile(r"[a-zA-Z0-9_.:%-]{1,256}\Z")
NAME = re.compile(r"[a-zA-Z0-9_-]{1,80}\Z")
STATUSES = {"idle", "queued", "preparing", "starting", "running", "waiting", "completed",
            "failed", "cancelled", "interrupted", "rolled_back"}
TOOLS = {"model": "t3_thread_configure", "launch": "t3_thread_launch", "export": "t3_thread_launch", "send": "t3_thread_send", "read": "t3_thread_read",
         "list": "t3_thread_list", "interrupt": "t3_thread_interrupt",
         "projects": "t3_project_list", "capabilities": "orchestrator_capabilities"}
FIELDS = {
    "launch": ({"projectId", "title", "message"}, {"modelSelection"}),
    "model": ({"projectId", "threadId"}, {"modelSelection"}),
    "send": ({"projectId", "threadId", "message"}, set()),
    "read": ({"threadId"}, {"afterPosition", "itemId", "textOffset", "limit", "maxCharsPerItem"}),
    "export": ({"projectId", "path"}, set()),
    "connect": (set(), {"endpoint", "environmentName"}),
    "confirm-connect": ({"attemptId"}, set()),
    "pair": ({"peer"}, set()),
    "confirm-pair": ({"redirect"}, set()),
    "register": ({"projectId", "workspaceRoot"}, set()),
    "disconnect": (set(), set()),
    "list": ({"projectId"}, {"cursor", "limit"}),
    "interrupt": ({"threadId"}, set()),
    "projects": (set(), {"cursor", "limit"}),
    "capabilities": (set(), set()),
}
SLOTS = threading.BoundedSemaphore(2)
STATUS_LOCK = threading.Lock()
STATUS_TIMES: deque[float] = deque()


def validate_model(selection: dict) -> None:
    def text(value: Any) -> bool:
        return isinstance(value, str) and 0 < len(value) <= 256 and value == value.strip() and value.isprintable()

    if not isinstance(selection, dict) or not {"instanceId", "model"} <= set(selection) <= {"instanceId", "model", "options"}:
        raise ApprovalError("Expected T3 instanceId, model and optional options")
    options = selection.get("options", {})
    if not text(selection["instanceId"]) or not text(selection["model"]) or not isinstance(options, dict) or len(options) > 32:
        raise ApprovalError("Invalid T3 model selection")
    if any(not text(key) or not (isinstance(value, bool) or text(value)) for key, value in options.items()):
        raise ApprovalError("Invalid T3 model option")


def validate_t3(operation: dict) -> None:
    if set(operation) != {"kind", "machine", "action", "arguments"} or operation["kind"] != "t3":
        raise ApprovalError("Invalid T3 operation fields")
    if not isinstance(operation["machine"], str) or not NAME.fullmatch(operation["machine"]):
        raise ApprovalError("Invalid T3 machine")
    action, args = operation["action"], operation["arguments"]
    if not isinstance(action, str) or action not in FIELDS or not isinstance(args, dict):
        raise ApprovalError("Unsupported T3 operation")
    if t3_approver(operation["machine"]) == ARTEM_ID and action in {"pair", "confirm-pair"}:
        if time.time() >= KITKAT_PAIR_UNTIL:
            raise ApprovalError("kitkat-pc pairing window closed")
    required, optional = FIELDS[action]
    if not required <= set(args) <= required | optional:
        raise ApprovalError("Invalid T3 arguments")
    for key, value in args.items():
        if key == "modelSelection":
            validate_model(value)
        elif key in {"afterPosition", "textOffset", "cursor", "limit", "maxCharsPerItem"}:
            maximum = 50000 if key == "maxCharsPerItem" else 100 if key == "limit" else 1000000000
            minimum = 1 if key in {"limit", "maxCharsPerItem"} else 0
            if type(value) is not int or not minimum <= value <= maximum:
                raise ApprovalError("Invalid T3 pagination")
        elif not isinstance(value, str) or not value.strip() or len(value) > (
            120000 if key == "message" else 4096 if key in {"workspaceRoot", "redirect"} else 512 if key in {"title", "endpoint"} else 256
        ) or any(ord(c) < 32 for c in value if key not in {"message", "title"}):
            raise ApprovalError("Invalid T3 text argument")
    if action == 'export':
        path = args['path']
        if len(path) > 240 or path.startswith(('/', '\\')) or '\\' in path or ':' in path or any(part in {'', '.', '..'} for part in path.split('/')):
            raise ApprovalError('Export requires a relative project file path without traversal')
    if action == "connect":
        if len(args) != 1:
            raise ApprovalError("Choose exactly one T3 endpoint or environment name")
        if "endpoint" in args:
            t3_endpoint(args["endpoint"])
    if action == "pair":
        if t3_approver(operation["machine"]) == ARTEM_ID:
            check_kitkat_origin(t3_endpoint(args["peer"]))
        elif not NAME.fullmatch(args["peer"]):
            raise ApprovalError("Invalid tailnet computer name")
    if "textOffset" in args and "itemId" not in args:
        raise ApprovalError("Text continuation requires itemId")


def check_t3_owner(machine: str, entry: dict) -> None:
    if entry.get("approver", OPERATOR_ID) != t3_approver(machine):
        raise ApprovalError("T3 registration belongs to another approver")


def connection(machine: str) -> dict:
    registry = t3_read('t3-machines.json', {})
    if not isinstance(registry, dict) or len(registry) > 20:
        raise ApprovalError("Invalid host T3 registry")
    entry = registry.get(machine)
    if not isinstance(entry, dict) or entry.get('disabled'):
        raise ApprovalError("T3 computer disconnected; use loylex t3 connect")
    check_t3_owner(machine, entry)
    fields = set(entry) - {"approver"}
    if fields not in ({'endpoint', 'tokenSecret', 'projects'}, {'endpoint', 'grantId', 'projects'}):
        raise ApprovalError("Invalid T3 computer registration")
    if 'tokenSecret' in entry and (not isinstance(entry['tokenSecret'], str) or not re.fullmatch(r'loylex-t3-[a-z0-9-]+', entry['tokenSecret'])):
        raise ApprovalError('Invalid T3 secret reference')
    projects = entry["projects"]
    if not isinstance(projects, dict) or any(
        not isinstance(key, str) or not IDENTIFIER.fullmatch(key) or
        not isinstance(value, str) or not value or len(value) > 4096 or
        any(ord(c) < 32 for c in value) for key, value in projects.items()
    ):
        raise ApprovalError("Invalid host T3 project registry")
    # Endpoint validation happens even at preflight, without reading a credential.
    T3Transport(entry["endpoint"], "preflight")
    return entry


def snapshot_t3(operation: dict) -> dict:
    validate_t3(operation)
    if operation['action'] == 'confirm-connect':
        from loylex_supervisor_http import T3_OAUTH
        return {**operation, 'confirmation': T3_OAUTH.confirmation(operation['machine'], operation['arguments']['attemptId'])}
    if operation['action'] in {'pair', 'confirm-pair'}:
        old = t3_read('t3-machines.json', {}).get(operation['machine'])
        if old is not None:
            check_t3_owner(operation['machine'], old)
        return {**operation, 'oldDigest': hashlib.sha256(encoded(old)).hexdigest()}
    if operation['action'] == 'connect':
        from loylex_supervisor_http import T3_OAUTH
        flow = T3_OAUTH.configuration()
        old = t3_read('t3-machines.json', {}).get(operation['machine'])
        if old is not None:
            check_t3_owner(operation["machine"], old)
        return {**operation, 'oldDigest': hashlib.sha256(encoded(old)).hexdigest(), 'loginFlow': flow,
                'enrollment': 'Temporary T3 account login. A separate confirmation is required before a full-access MCP grant is created.'}
    entry = connection(operation["machine"])
    project = operation["arguments"].get("projectId")
    if operation["action"] in {"launch", "send", "export", "model"} and project not in entry["projects"]:
        raise ApprovalError("T3 project folder must be registered on the host")
    target = {key: entry[key] for key in ("endpoint", "tokenSecret", "grantId") if key in entry}
    return {**({"exportPrompt": export_prompt(operation["arguments"]["path"])} if operation["action"] == "export" else {}), **operation, "connection": target, "requestKey": uuid.uuid4().hex,
            "workspaceRoot": entry["projects"].get(project),
            "connectionSha256": hashlib.sha256(encoded(entry)).hexdigest(),
            "executionMode": "full-access", "resultAccess": "requesting-agent"}


def call_t3(entry: dict, tool: str, arguments: dict) -> dict:
    if not SLOTS.acquire(blocking=False):
        raise ApprovalError("T3 bridge is busy")
    try:
        if 'tokenSecret' in entry:
            token = secret(entry['tokenSecret'])
        else:
            credential = t3_read('t3-credentials.json', {}).get(next((name for name, item in t3_read('t3-machines.json', {}).items() if item == entry), ''), {})
            if credential.get('grantId') != entry['grantId'] or credential.get('expiresAt', 0) <= time.time() + 30:
                raise ApprovalError('T3 access expired or changed; reconnect this computer')
            token = credential['accessToken']
        return T3Transport(entry["endpoint"], token).call(tool, arguments)
    finally:
        SLOTS.release()


def receipt(value: dict) -> dict:
    # Mutation receipts cannot become a side channel for session content.
    result = {}
    for key in ("threadId", "runId", "messageId"):
        if key in value:
            item = value[key]
            if item is not None and (not isinstance(item, str) or not IDENTIFIER.fullmatch(item)):
                raise ApprovalError("Invalid T3 receipt identifier")
            result[key] = item
    if "status" in value:
        status = value["status"]
        if status is not None and (not isinstance(status, str) or status not in STATUSES | {"interrupt_requested", "no_active_run"}):
            raise ApprovalError("Invalid T3 receipt status")
        result["status"] = status
    if "threadId" not in result:
        raise ApprovalError("Missing T3 receipt thread identifier")
    return result


def execute_t3(saved: dict, notify: Any = None) -> dict:
    operation = {key: saved[key] for key in ("kind", "machine", "action", "arguments")}
    validate_t3(operation)
    if operation['action'] == 'confirm-connect':
        from loylex_supervisor_http import T3_OAUTH
        return T3_OAUTH.complete(operation['machine'], saved['confirmation'])
    if operation['action'] in {'pair', 'confirm-pair'}:
        return pair_t3(operation, saved['oldDigest'])
    if operation['action'] == 'connect':
        from loylex_supervisor_http import T3_OAUTH
        with T3_OAUTH.lock:
            old = t3_read('t3-machines.json', {}).get(operation['machine'])
            if hashlib.sha256(encoded(old)).hexdigest() != saved['oldDigest'] or T3_OAUTH.configuration() != saved.get('loginFlow'):
                raise ApprovalError('T3 connection target changed; submit a new request')
            return T3_OAUTH.begin(operation['machine'], **operation['arguments'], notify=notify)
    entry = connection(operation["machine"])
    target = {key: entry[key] for key in ("endpoint", "tokenSecret", "grantId") if key in entry}
    if target != saved["connection"] or hashlib.sha256(encoded(entry)).hexdigest() != saved["connectionSha256"]:
        raise ApprovalError("T3 connection changed; submit a new request")
    action = operation["action"]
    args = dict(operation["arguments"])
    if action in {'register', 'disconnect'}:
        from loylex_supervisor_http import T3_OAUTH
        with T3_OAUTH.lock:
            registry = t3_read('t3-machines.json', {})
            if registry.get(operation['machine']) != entry:
                raise ApprovalError('T3 connection changed; submit a new request')
            if action == 'register':
                project = call_t3(entry, 't3_project_read', {'projectId': args['projectId']})
                if project.get('workspaceRoot') != args['workspaceRoot']:
                    raise ApprovalError('T3 project folder does not match the approved folder')
                entry['projects'][args['projectId']] = args['workspaceRoot']
            else:
                entry['disabled'] = True
                pending = t3_read('t3-pending.json', {})
                cancelled = pending.pop(operation['machine'], {})
                T3_OAUTH.expire(cancelled.get('attemptId'))
                t3_write('t3-pending.json', pending)
            registry[operation['machine']] = entry
            t3_write('t3-machines.json', registry)
            return {'machine': operation['machine'], 'state': 'project_registered' if action == 'register' else 'disconnected'}
    if action in {"launch", "send", "export", "model"}:
        project_id = args["projectId"]
        actual = call_t3(entry, "t3_project_read", {"projectId": project_id})
        if actual.get("workspaceRoot") != saved["workspaceRoot"]:
            raise ApprovalError("T3 project folder changed; submit a new request")
        if action != "model":
            args["clientRequestId"] = saved["requestKey"]
    if action == 'export':
        path = args.pop('path')
        if saved.get('exportPrompt') != export_prompt(path):
            raise ApprovalError('Export instructions changed; submit a new request')
        args.update(title='Export ' + path, message=export_prompt(path))
    if action in {'launch', 'export'}:
        args.update(runtimeMode="full-access", interactionMode="default", workspaceStrategy={"type": "root"})
    elif action in {"send", "model"}:
        project_id = args.pop("projectId")
        found = False
        for cursor in range(0, 1000, 100):
            shells = call_t3(entry, "t3_thread_list", {"projectId": project_id, "cursor": cursor, "limit": 100})
            for shell in shells.get("threads", []):
                if shell.get("threadId") == args["threadId"]:
                    if (action == "send" or "modelSelection" in args) and (shell.get("runtimeMode") != "full-access" or shell.get("interactionMode") != "default"):
                        raise ApprovalError("T3 session is not in full-access/default mode; operation cancelled")
                    found = True
                    break
            if found or shells.get("nextCursor") is None:
                break
        if not found:
            raise ApprovalError("T3 session not found in first 1000 project sessions; operation cancelled")
        if action == "send":
            args["mode"] = "queue"
    elif action == "read":
        args.update(view="messages", runLimit=1)
        args.setdefault("limit", 20)
        args.setdefault("maxCharsPerItem", 10000)
    elif action == "interrupt":
        args["stop"] = True
    value = call_t3(entry, TOOLS[action], args)
    return receipt(value) if action in {"launch", "send", "interrupt", "export"} else value


def pair_t3(operation: dict, old_digest: str) -> dict:
    from urllib.parse import urlencode
    from loylex_approval_execution import t3_mcp_authorization, t3_mcp_token, t3_store_grant
    from loylex_approval_host import t3_tailnet_origin
    from loylex_supervisor_http import T3_OAUTH
    machine = operation['machine']
    with T3_OAUTH.lock:
        if hashlib.sha256(encoded(t3_read('t3-machines.json', {}).get(machine))).hexdigest() != old_digest:
            raise ApprovalError('T3 connection target changed; submit a new request')
        pairing = t3_read('t3-pairing.json', {})
        if operation['action'] == 'pair':
            peer = operation['arguments']['peer']
            origin = t3_endpoint(peer) if t3_approver(machine) == ARTEM_ID else t3_tailnet_origin(peer)
            authorization = t3_mcp_authorization(T3_OAUTH, origin)
            pairing[machine] = {'origin': origin, 'authorization': authorization, 'expiresAt': int(time.time()) + 600}
            t3_write('t3-pairing.json', pairing)
            return {'machine': machine, 'state': 'awaiting_approval',
                    'authorizationUrl': origin + '/oauth/mcp/authorize?' + urlencode(authorization['request'])}
        pending = pairing.pop(machine, None)
        t3_write('t3-pairing.json', pairing)
        if pending is None or pending['expiresAt'] <= time.time():
            raise ApprovalError('T3 pairing expired or was already used; start it again')
        if t3_approver(machine) == ARTEM_ID:
            check_kitkat_origin(pending['origin'])
        token, expires = t3_mcp_token(T3_OAUTH, pending['origin'], pending['authorization'], operation['arguments']['redirect'])
        t3_store_grant(machine, pending['origin'], token, expires)
        return {'machine': machine, 'state': 'connected'}


def t3_status(payload: dict) -> dict:
    if set(payload) != {"machine", "threadId"}:
        raise ApprovalError("Expected machine and threadId")
    if (not isinstance(payload["machine"], str) or not NAME.fullmatch(payload["machine"]) or
            not isinstance(payload["threadId"], str) or not IDENTIFIER.fullmatch(payload["threadId"])):
        raise ApprovalError("Invalid T3 status target")
    with STATUS_LOCK:
        now = time.monotonic()
        while STATUS_TIMES and STATUS_TIMES[0] <= now - 60:
            STATUS_TIMES.popleft()
        if len(STATUS_TIMES) >= 120:
            raise ApprovalError("T3 status rate limit reached")
        STATUS_TIMES.append(now)
    # wait returns run state only, unlike read/list/task_status which expose content.
    value = call_t3(connection(payload["machine"]), "t3_thread_wait", {
        "threadId": payload["threadId"], "timeoutMs": 1,
    })
    if value.get("threadId") != payload["threadId"] or value.get("status") not in STATUSES:
        raise ApprovalError("Invalid T3 status response")
    checked = receipt(value)
    return {"machine": payload["machine"], **{key: checked.get(key) for key in ("threadId", "runId", "status")}}


def t3_connection_status(payload: dict) -> dict:
    from loylex_supervisor_http import T3_OAUTH
    return T3_OAUTH.status(payload)


def export_prompt(path: str) -> str:
    return ('Export exactly this project-relative file: ' + json.dumps(path) +
            '. Resolve its real path first; refuse symlinks escaping the project root, non-regular files, '
            'credentials/secrets and files larger than 32768 bytes. Do not modify anything. '
            'Return only a JSON object (no markdown): {"loylexExport":1,"path":<the exact requested relative path>,'
            '"size":<byte count>,"sha256":<SHA-256 hex of original bytes>,"base64":<base64 of original bytes>}. '
            'If you cannot safely export it, explain the refusal instead; never fake file content.')
