import hmac
import sqlite3
from typing import Any

from loylex_approval_host import ApprovalError, t3_read
from loylex_http import HttpError


class T3Notices:
    def _t3_result_notice(self, row: sqlite3.Row, snapshot: dict[str, Any], result: dict[str, Any]) -> None:
        try:
            if snapshot['action'] in {'confirm-connect', 'confirm-pair'}:
                self._telegram('sendMessage', {'chat_id': row['chat_id'], 'text': 'T3 подключён. Можно выбирать проект и запускать задачи.', 'reply_parameters': {'message_id': row['reply_id']}})
            if snapshot['action'] == 'connect':
                self._telegram('sendMessage', {
                    'chat_id': row['chat_id'],
                    'text': 'Открой ссылку T3 Connect и подтверди код: ' + str(result.get('userCode', '')) + '. Затем здесь появится кнопка подтверждения конкретного компьютера.',
                    'reply_parameters': {'message_id': row['reply_id']},
                    **({'message_thread_id': row['thread_id']} if row['thread_id'] is not None else {}),
                    'reply_markup': {'inline_keyboard': [[{'text': 'Подключить T3', 'url': result['authorizationUrl']}]]}})
            if snapshot['action'] == 'pair':
                self._telegram('sendMessage', {
                    'chat_id': row['chat_id'],
                    'text': 'Открой ссылку на подключаемом компьютере, выбери Full access и подтверди. Браузер уйдёт на 127.0.0.1 и не откроется: скопируй этот адрес и пришли его реплаем. Без ключа с хоста код в нём бесполезен. Ссылка живёт 10 минут.',
                    'reply_parameters': {'message_id': row['reply_id']},
                    **({'message_thread_id': row['thread_id']} if row['thread_id'] is not None else {}),
                    'reply_markup': {'inline_keyboard': [[{'text': 'Подключить T3', 'url': result['authorizationUrl']}]]}})
        except HttpError:
            pass  # URL remains available through the approved result, never rerun login automatically.

    def _t3_connection_notice(self, identifier: str, machine: str, state: str, attempt: str) -> None:
        pending = t3_read('t3-pending.json', {}).get(machine, {})
        if pending.get('attemptId') != attempt:
            return
        row = self._row(identifier)
        if state == 'confirmation_required':
            self.submit({'chatId': row['chat_id'], 'replyId': row['reply_id'], 'threadId': row['thread_id'],
                         'operation': {'kind': 't3', 'machine': machine, 'action': 'confirm-connect', 'arguments': {'attemptId': attempt}}})
        else:
            self._telegram('sendMessage', {'chat_id': row['chat_id'], 'text': 'Вход T3 не завершён. Запроси новую ссылку; команды на компьютере не запускались.',
                                           'reply_parameters': {'message_id': row['reply_id']}})


def complete_t3_enrollment(self: Any, machine: str, record: dict, account: str) -> None:
    import re
    from urllib.parse import quote
    from loylex_approval_host import T3ProofKey, t3_endpoint
    # Account login is temporary: it is never persisted. Find exactly the
    # approved computer; duplicate labels or changed endpoints fail closed.
    environments = self.request(self.RELAY, '/v1/environments', token=account).get('environments')
    if not isinstance(environments, list) or len(environments) > 100:
        raise ApprovalError('Invalid T3 environment list')
    matches = []
    for item in environments:
        origin = t3_endpoint(item['endpoint']['httpBaseUrl'].rstrip('/') + '/mcp')
        if (record['environmentName'] is not None and item.get('label') == record['environmentName']) or (record['endpoint'] is not None and origin == t3_endpoint(record['endpoint'])):
            matches.append((item, origin))
    if len(matches) != 1:
        raise ApprovalError('Expected exactly one matching T3 computer')
    item, origin = matches[0]
    environment_id = item.get('environmentId')
    if environment_id != record['environmentId']:
        raise ApprovalError('T3 computer identity changed after confirmation')
    if not isinstance(environment_id, str) or not re.fullmatch(r'[A-Za-z0-9_.:-]{1,256}', environment_id):
        raise ApprovalError('Invalid T3 environment identity')
    with self.lock:
        self.lease(machine, record)
    key = T3ProofKey()
    relay = self.request(self.RELAY, '/v1/client/dpop-token', {
        'grant_type': 'urn:ietf:params:oauth:grant-type:token-exchange', 'subject_token': account,
        'subject_token_type': 'urn:ietf:params:oauth:token-type:jwt',
        'requested_token_type': 'urn:ietf:params:oauth:token-type:access_token',
        'resource': self.RELAY, 'scope': 'environment:connect', 'client_id': 't3-web'}, key=key, form=True)
    if relay.get('token_type') != 'DPoP':
        raise ApprovalError('Relay did not issue a proof-bound grant')
    connected = self.request(self.RELAY, '/v1/environments/' + quote(environment_id, safe='') + '/connect',
                             {'clientProofKeyThumbprint': key.thumbprint}, token=relay['access_token'], key=key)
    if connected.get('environmentId') != environment_id or t3_endpoint(connected['endpoint']['httpBaseUrl'].rstrip('/') + '/mcp') != origin:
        raise ApprovalError('T3 connection target changed')
    session = self.request(origin, '/oauth/token', {
        'grant_type': 'urn:ietf:params:oauth:grant-type:token-exchange',
        'subject_token': connected['credential'], 'subject_token_type': 'urn:t3:params:oauth:token-type:environment-bootstrap',
        'requested_token_type': 'urn:ietf:params:oauth:token-type:access_token',
        'scope': ' '.join(self.SCOPES + ['access:write']), 'client_label': 'Loylex enrollment'}, key=key, form=True)
    if session.get('token_type') != 'DPoP':
        raise ApprovalError('Environment did not issue a proof-bound grant')
    # Use the ordinary authorized delegation endpoint. No proof-bound
    # credential is downgraded/reinterpreted or passed to the MCP endpoint.
    pairing = self.request(origin, '/api/auth/pairing-token', {'label': 'Loylex MCP', 'scopes': self.SCOPES},
                           token=session['access_token'], key=key)
    token, expires = t3_mcp_grant(self, origin, pairing['credential'])
    with self.lock:
        self.lease(machine, record)
        t3_store_grant(machine, origin, token, expires)


def t3_mcp_authorization(oauth: Any, origin: str) -> dict:
    import base64
    import hashlib
    import secrets
    client = oauth.request(origin, '/oauth/mcp/register', {
        'client_name': 'Loylex · approved Telegram tasks', 'redirect_uris': [oauth.CALLBACK],
        'grant_types': ['authorization_code'], 'response_types': ['code'], 'token_endpoint_auth_method': 'none'})
    verifier, state = secrets.token_urlsafe(48), secrets.token_urlsafe(32)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
    return {'verifier': verifier, 'request': {
        'client_id': client['client_id'], 'redirect_uri': oauth.CALLBACK, 'response_type': 'code',
        'code_challenge_method': 'S256', 'code_challenge': challenge, 'state': state, 'resource': origin + '/mcp'}}


def t3_mcp_token(oauth: Any, origin: str, authorization: dict, redirect_to: str) -> tuple[str, int]:
    from urllib.parse import parse_qs, urlsplit
    redirect = urlsplit(redirect_to)
    query = parse_qs(redirect.query, keep_blank_values=True, max_num_fields=8)
    if (redirect._replace(query='').geturl() != oauth.CALLBACK or set(query) != {'iss', 'state', 'code'}
            or any(len(v) != 1 for v in query.values()) or query['iss'][0] != origin
            or not hmac.compare_digest(query['state'][0], authorization['request']['state'])):
        raise ApprovalError('Invalid T3 enrollment response')
    result = oauth.request(origin, '/oauth/mcp/token', {
        'grant_type': 'authorization_code', 'code': query['code'][0], 'client_id': authorization['request']['client_id'],
        'redirect_uri': oauth.CALLBACK, 'code_verifier': authorization['verifier'], 'resource': origin + '/mcp'}, form=True)
    token, expires = result.get('access_token'), result.get('expires_in')
    if (result.get('token_type', '').lower() != 'bearer' or not isinstance(token, str) or not 1 <= len(token) <= 8192
            or any(ord(c) <= 32 or ord(c) >= 127 for c in token) or type(expires) is not int or not 60 <= expires <= 31 * 86400
            or set(result.get('scope', '').split()) != set(oauth.SCOPES)):
        raise ApprovalError('T3 did not grant the requested full-access MCP session')
    return token, expires


def t3_mcp_grant(oauth: Any, origin: str, code: str) -> tuple[str, int]:
    authorization = t3_mcp_authorization(oauth, origin)
    decision = oauth.request(origin, '/oauth/mcp/decision', {
        'authorization': authorization['request'], 'decision': {'_tag': 'pairing-code', 'access': 'full-access', 'code': code}})
    return t3_mcp_token(oauth, origin, authorization, decision['redirectTo'])


def t3_store_grant(machine: str, origin: str, token: str, expires: int) -> None:
    import secrets
    import time
    from loylex_approval_host import t3_write
    from loylex_approval_validation import check_t3_owner, t3_approver
    from loylex_direct_access import OPERATOR_ID
    registry = t3_read('t3-machines.json', {})
    if len(registry) >= 20 and machine not in registry:
        raise ApprovalError('T3 computer limit reached')
    old = registry.get(machine)
    if old is not None:
        check_t3_owner(machine, old)
    grant = secrets.token_hex(16)
    credentials = t3_read('t3-credentials.json', {})
    credentials[machine] = {'accessToken': token, 'expiresAt': int(time.time()) + expires, 'grantId': grant}
    t3_write('t3-credentials.json', credentials)
    registry[machine] = {'endpoint': origin + '/mcp', 'grantId': grant,
                         'projects': old['projects'] if old and old['endpoint'] == origin + '/mcp' else {}}
    approver = t3_approver(machine)
    if approver != OPERATOR_ID:
        registry[machine]['approver'] = approver
    t3_write('t3-machines.json', registry)
