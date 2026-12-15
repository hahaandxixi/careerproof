"""Offline HTTP transcripts for verify_public_login. Never use credentials or a live host."""

import io
import json
import ssl
import unittest
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from email.message import Message
from unittest.mock import Mock, patch

if __package__:
    from . import verify_public_login as probe
else:
    import verify_public_login as probe


HOST = "careers.example.test"
ORIGIN = "https://" + HOST
ROOT = "/backend/api/v1"
PASSWORD = "offline-input-marker"
ACCESS = "careerproof_access=offline-access; Path=/; HttpOnly; Secure; SameSite=lax"
REFRESH = "careerproof_refresh=offline-refresh; Path=/; secure; httponly; SameSite=lax"
DELETE = [name + "=; Max-Age=0; Path=/" for name in probe.COOKIES]
ANON = {"authenticated": False, "hasRefreshSession": False, "user": None}


class Response(io.BytesIO):
    def __init__(self, data=None, *, status=200, code=0, cookies=(), location=None):
        super().__init__(json.dumps({"code": code, "data": data}).encode())
        self.status = status
        self.headers = Message()
        if location is not None:
            self.headers["Location"] = location
        for value in cookies:
            self.headers["Set-Cookie"] = value

    def info(self):
        return self.headers


def account(role):
    return role + "@example.test", PASSWORD


def user(role):
    return {"id": "id-" + role, "email": account(role)[0], "role": role, "isActive": True}


def flow(role):
    identity = user(role)
    return [
        Response({"user": identity}, cookies=(ACCESS, REFRESH)),
        Response({"authenticated": True, "hasRefreshSession": True, "user": identity}),
        Response(identity),
        Response({}, cookies=DELETE),
        Response(ANON),
        Response({}, status=401, code=4015),
    ]


class PublicLoginTest(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.replies = [Response(status=308, location=ORIGIN + "/"), Response()]
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(
            patch("socket.create_connection", side_effect=AssertionError("offline"))
        )
        stack.enter_context(patch.object(ssl.SSLContext, "load_default_certs"))
        stack.enter_context(patch.object(probe.http, "HTTPConnection", self.connect(False)))
        stack.enter_context(patch.object(probe.http, "HTTPSConnection", self.connect(True)))

    def connect(self, secure):
        def factory(host, *, timeout, context=None):
            self.assertEqual(host, HOST)
            self.assertGreater(timeout, 0)
            if secure:
                self.assertTrue(context.check_hostname)
                self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
            conn = Mock()

            def request(method, path, body=None, headers=None):
                self.calls.append((secure, method, path, body, headers or {}))
                if not secure:
                    self.assertEqual((method, path, body, headers), ("GET", "/", None, None))
                self.assertNotIn("?", path)

            conn.request.side_effect = request
            conn.getresponse.side_effect = [self.replies.pop(0)]
            return conn

        return factory

    def test_two_roles_are_isolated_and_logout_uses_the_same_cookie_jar(self):
        self.replies += flow("student") + flow("enterprise")
        probe.verify_public_login(ORIGIN, account)
        self.assertEqual(len(self.calls), 14)
        self.assertEqual(self.calls[0][:3], (False, "GET", "/"))
        self.assertEqual(self.calls[1][:3], (True, "GET", "/"))
        for offset, role in ((2, "student"), (8, "enterprise")):
            calls = self.calls[offset : offset + 6]
            self.assertEqual(
                [(s, m, p) for s, m, p, _, _ in calls],
                [
                    (True, "POST", ROOT + "/auth/login"),
                    (True, "GET", ROOT + "/auth/session"),
                    (True, "GET", ROOT + "/users/me"),
                    (True, "POST", ROOT + "/auth/logout"),
                    (True, "GET", ROOT + "/auth/session"),
                    (True, "GET", ROOT + "/users/me"),
                ],
            )
            self.assertEqual(
                json.loads(calls[0][3]), {"email": account(role)[0], "password": PASSWORD}
            )
            for i, (_, _, _, body, headers) in enumerate(calls):
                if i in (1, 2, 3):
                    self.assertEqual(
                        set(headers["Cookie"].split("; ")),
                        {
                            "careerproof_access=offline-access",
                            "careerproof_refresh=offline-refresh",
                        },
                    )
                else:
                    self.assertNotIn("Cookie", headers)
                if i:
                    self.assertNotIn(PASSWORD.encode(), body or b"")

    def test_origin_and_redirect_rejections_happen_before_collecting_credentials(self):
        credentials = Mock(side_effect=AssertionError("unexpected prompt"))
        for bad in (
            "http://" + HOST,
            ORIGIN + "/login",
            "https://name@" + HOST,
            ORIGIN + ":8443",
            ORIGIN + "#x",
            ORIGIN + "?x",
            ORIGIN + "\n",
        ):
            with self.subTest(origin=bad), self.assertRaises(probe.CheckFailed):
                probe.verify_public_login(bad, credentials)
        self.assertFalse(self.calls)
        for target in ("http://" + HOST, ORIGIN + ".invalid/", "//" + HOST, None):
            self.replies = [Response(status=301, location=target)]
            with self.subTest(target=target), self.assertRaises(probe.CheckFailed):
                probe.verify_public_login(ORIGIN, credentials)
        self.replies = [Response(status=302, location=ORIGIN), ssl.SSLCertVerificationError()]
        with self.assertRaises(ssl.SSLCertVerificationError):
            probe.verify_public_login(ORIGIN, credentials)
        credentials.assert_not_called()

    def test_no_redirect_or_password_retry_on_login(self):
        for status in (301, 302, 307, 308, 401, 429):
            self.calls.clear()
            self.replies = [
                Response(status=301, location=ORIGIN),
                Response(),
                Response(status=status, location="https://other.example.test/"),
            ]
            with self.subTest(status=status), self.assertRaises(probe.CheckFailed):
                probe.verify_public_login(ORIGIN, account)
            self.assertEqual(len(self.calls), 3)
            self.assertEqual(self.calls[-1][2], ROOT + "/auth/login")

    def test_repeated_account_is_rejected_before_a_second_login(self):
        self.replies += flow("student")
        with self.assertRaises(probe.CheckFailed):
            probe.verify_public_login(ORIGIN, lambda _: account("student"))
        self.assertEqual(sum(call[2] == ROOT + "/auth/login" for call in self.calls), 1)

    def test_cross_origin_location_with_a_live_session_only_triggers_same_host_logout(self):
        self.replies += [
            flow("student")[0],
            Response(status=307, location="https://other.example.test/"),
            Response({}, cookies=DELETE),
        ]
        with self.assertRaises(probe.CheckFailed):
            probe.verify_public_login(ORIGIN, account)
        self.assertEqual(len(self.calls), 5)
        self.assertEqual(self.calls[-1][2], ROOT + "/auth/logout")
        self.assertIsNone(self.calls[-1][3])

    def test_cookie_validation_is_per_cookie_and_invalid_sessions_are_closed(self):
        for cookies in (
            (ACCESS,),
            (REFRESH,),
            (ACCESS, REFRESH, ACCESS),
            (ACCESS.replace("Secure", "NotSecure"), REFRESH),
            (ACCESS, REFRESH.replace("httponly", "unrelated=httponly")),
        ):
            self.calls.clear()
            self.replies = [
                Response(status=308, location=ORIGIN),
                Response(),
                Response({"user": user("student")}, cookies=cookies),
                Response({}, cookies=DELETE),
            ]
            with self.subTest(cookies=cookies), self.assertRaises(probe.CheckFailed):
                probe.verify_public_login(ORIGIN, account)
            self.assertEqual(self.calls[-1][2], ROOT + "/auth/logout")

    def test_identity_and_both_session_flags_are_checked_before_logout(self):
        student = user("student")
        session = {"authenticated": True, "hasRefreshSession": True, "user": student}
        for step, response in (
            (0, Response({"user": {**student, "role": "enterprise"}}, cookies=(ACCESS, REFRESH))),
            (
                0,
                Response(
                    {"user": {**student, "email": "other@example.test"}}, cookies=(ACCESS, REFRESH)
                ),
            ),
            (1, Response({**session, "user": {**student, "id": "another"}})),
            (1, Response({**session, "authenticated": False})),
            (1, Response({**session, "hasRefreshSession": False})),
            (2, Response({**student, "role": "admin"})),
        ):
            self.calls.clear()
            self.replies = [Response(status=308, location=ORIGIN), Response()] + flow("student")[
                :step
            ]
            self.replies += [response, Response({}, cookies=DELETE)]
            with self.subTest(step=step), self.assertRaises(probe.CheckFailed):
                probe.verify_public_login(ORIGIN, account)
            self.assertEqual(self.calls[-1][2], ROOT + "/auth/logout")

    def test_logout_must_expire_both_cookies_then_prove_session_and_me_are_anonymous(self):
        for step, response in (
            (3, Response({}, cookies=DELETE[:1])),
            (4, Response({**ANON, "hasRefreshSession": True})),
            (4, Response({**ANON, "user": user("student")})),
            (5, Response(user("student"))),
            (5, Response({}, status=401, code=4010)),
        ):
            self.replies = [Response(status=308, location=ORIGIN), Response()] + flow("student")[
                :step
            ]
            self.replies.append(response)
            with self.subTest(step=step), self.assertRaises(probe.CheckFailed):
                probe.verify_public_login(ORIGIN, account)

    def test_cli_does_not_print_credentials_or_server_errors(self):
        markers = [PASSWORD, account("student")[0], "offline-access", "offline-refresh"]
        self.replies.append(OSError(" ".join(markers)))
        output = io.StringIO()
        with (
            patch.object(probe.getpass, "getpass", side_effect=account("student")),
            redirect_stdout(output),
            redirect_stderr(output),
        ):
            self.assertEqual(probe.main([ORIGIN]), 1)
            self.assertEqual(probe.main([ORIGIN, PASSWORD]), 2)
        for marker in markers:
            self.assertNotIn(marker, output.getvalue())

    def test_cli_getpass_inputs_and_success_message_contain_no_secrets(self):
        self.replies += flow("student") + flow("enterprise")
        inputs = [*account("student"), *account("enterprise")]
        output = io.StringIO()
        with (
            patch.object(probe.getpass, "getpass", side_effect=inputs) as get,
            redirect_stdout(output),
            redirect_stderr(output),
        ):
            self.assertEqual(probe.main([ORIGIN]), 0)
        self.assertEqual(get.call_count, 4)
        for marker in [*inputs, "offline-access", "offline-refresh"]:
            self.assertNotIn(marker, output.getvalue())

    def test_invalid_login_json_never_skips_session_cleanup(self):
        broken = Response(cookies=(ACCESS, REFRESH))
        broken.truncate(1)
        self.replies += [broken, Response({}, cookies=DELETE)]
        with self.assertRaises(json.JSONDecodeError):
            probe.verify_public_login(ORIGIN, account)
        self.assertEqual(self.calls[-1][2], ROOT + "/auth/logout")


if __name__ == "__main__":
    unittest.main()
