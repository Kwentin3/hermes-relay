"""Native Relay WebSocket boundary; synthetic credentials and loopback only."""
import asyncio
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from typing import Any, Callable
from unittest.mock import patch


async def eventually(predicate: Callable[[], bool]) -> None:
    end = time.monotonic() + 3
    while not predicate():
        assert time.monotonic() < end, 'Native connection cleanup did not finish'
        await asyncio.sleep(0.01)


async def exercise_shared_peer(home: Path) -> dict[str, bool | float]:
    from aiohttp import WSMsgType, WebSocketError, web
    from aiohttp.test_utils import TestClient, TestServer
    from plugin.relay.config import RelayConfig
    from plugin.relay.server import RelayServer, handle_ws, handle_desktop_health

    server = RelayServer(RelayConfig(host='127.0.0.1', hermes_config_path=str(home / 'config.yaml')))
    app = web.Application()
    app['server'] = server
    completed_sockets = {}

    async def observed_ws(request: web.Request) -> web.WebSocketResponse:
        response = await handle_ws(request)
        completed_sockets[request.query.get('case', 'ordinary')] = response
        return response

    app.router.add_get('/ws', observed_ws)
    app.router.add_get('/desktop/health', handle_desktop_health)
    client = TestClient(TestServer(app, host='127.0.0.1'))
    await client.start_server()
    results = {}

    async def authenticate(payload: dict[str, Any], headers: dict[str, str] | None = None) -> tuple[Any, dict[str, Any]]:
        ws = await client.ws_connect('/ws', headers=headers)
        await ws.send_json({'channel': 'system', 'type': 'auth', 'payload': payload})
        message = await ws.receive_json(timeout=3)
        return ws, message

    try:
        good = server.sessions.create_session('synthetic-good', 'good-device', ttl_seconds=3600,
                                               client_surface='desktop', issue_refresh_token=True)
        stale = server.sessions.create_session('synthetic-stale', 'stale-device', ttl_seconds=1)
        stale.expires_at = time.time() - 1
        for _ in range(5):
            ws, message = await authenticate({'session_token': stale.token, 'device_id': good.device_id})
            assert message['type'] == 'auth.fail'
            await ws.close()
        assert server.rate_limiter.is_blocked('127.0.0.1')
        results['five_expired_tokens_block_native_ip'] = True

        good_ws, message = await authenticate({'session_token': good.token, 'device_id': good.device_id})
        assert message['type'] == 'auth.ok'
        await good_ws.send_json({'channel': 'desktop', 'type': 'desktop.status', 'payload': {
            'advertised_tools': ['desktop_checksum'], 'device_id': 'claimed-other-device'}})
        await eventually(lambda: server.client_count == 1)
        async def ready_health() -> dict[str, Any]:
            response = await client.get('/desktop/health')
            return await response.json()
        end = time.monotonic() + 3
        while True:
            health = await ready_health()
            if health['connected']:
                break
            assert time.monotonic() < end
            await asyncio.sleep(0.01)
        assert len(health['clients']) == 1
        assert health['clients'][0]['authenticated_device_id'] == good.device_id
        assert server.rate_limiter.is_blocked('127.0.0.1')
        results['valid_other_client_auth_and_native_desktop_health'] = True

        # Caller identity and forwarded headers cannot waive the native secret.
        bad_ws, message = await authenticate({'session_token': stale.token, 'device_id': good.device_id},
                                            headers={'X-Forwarded-For': '203.0.113.40',
                                                     'X-Hermes-Proxy-Peer': '203.0.113.40'})
        assert message['type'] == 'auth.fail' and 'Too many' in message['payload']['reason']
        close = await bad_ws.receive(timeout=3)
        assert close.type == WSMsgType.CLOSE and close.data == 1008
        await bad_ws.close()
        assert server.client_count == 1
        results['invalid_token_claimed_id_and_headers_still_blocked'] = True

        code = server.pairing.generate_code()
        pair_ws, message = await authenticate({'pairing_code': code, 'device_id': 'new-device'})
        assert message['type'] == 'auth.fail' and 'Too many' in message['payload']['reason']
        await pair_ws.close()
        assert server.pairing.validate_code(code)
        results['blocked_pairing_code_not_consumed'] = True
        await good_ws.close()
        await eventually(lambda: not server._clients and not server._client_tasks and not server._client_capabilities)

        recover = server.sessions.create_session('synthetic-refresh', 'refresh-device', ttl_seconds=3600,
                                                  issue_refresh_token=True)
        refresh, old = recover.refresh_token, recover.token
        recover.expires_at = time.time() - 1
        refresh_ws, message = await authenticate({'session_token': old, 'refresh_token': refresh,
                                                  'device_id': recover.device_id})
        assert message['type'] == 'auth.ok'
        assert message['payload']['session_token'] != old
        assert server.rate_limiter.is_blocked('127.0.0.1')
        await refresh_ws.close()
        await eventually(lambda: not server._clients and not server._client_tasks and not server._client_capabilities)
        results['native_refresh_secret_retains_its_existing_recovery'] = True

        under_limit = await client.ws_connect('/ws')
        await under_limit.send_str('x' * (4 * 1024 * 1024 - 1))
        message = await under_limit.receive_json(timeout=3)
        assert message['type'] == 'auth.fail' and message['payload']['reason'] == 'Invalid message format'
        await under_limit.close()
        oversized = await client.ws_connect('/ws?case=oversized')
        try:
            await oversized.send_str('x' * (4 * 1024 * 1024 + 1))
        except ConnectionError:
            # The native parser may close before the large send drains.
            # Assert its actual parser error below, rather than accept a reset.
            pass
        await eventually(lambda: 'oversized' in completed_sockets)
        error = completed_sockets['oversized'].exception()
        assert isinstance(error, WebSocketError) and error.code == 1009
        await oversized.close()
        results['native_four_mib_frame_limit_preserved'] = True

        idle = await client.ws_connect('/ws')
        started = time.monotonic()
        message = await idle.receive_json(timeout=35)
        elapsed = time.monotonic() - started
        assert message['type'] == 'auth.fail'
        assert message['payload']['reason'] == 'Authentication timeout'
        assert 29 <= elapsed <= 34
        await idle.close()
        await eventually(lambda: not server._clients and not server._client_tasks and not server._client_capabilities)
        results['native_auth_deadline_seconds'] = round(elapsed, 3)
        results['closed_connections_leave_no_client_tasks_or_capabilities'] = True
        return results
    finally:
        await client.close()
        await server.close()


class SharedProxyAuthenticationTests(unittest.IsolatedAsyncioTestCase):
    async def test_native_credentials_survive_another_clients_ip_block(self) -> None:
        with tempfile.TemporaryDirectory(prefix="relay-shared-peer-") as scratch:
            home = Path(scratch)
            with patch.dict(os.environ, HOME=str(home), HERMES_HOME=str(home),
                            HERMES_RELAY_HOME=str(home / "relay")):
                # This test also waits for the real native 30-second deadline.
                results = await asyncio.wait_for(exercise_shared_peer(home), timeout=45)
            self.assertTrue(results["valid_other_client_auth_and_native_desktop_health"])
            self.assertTrue(results["closed_connections_leave_no_client_tasks_or_capabilities"])


if __name__ == "__main__":
    unittest.main()
