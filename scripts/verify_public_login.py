"""Run once with two existing, dedicated test accounts on your HTTPS deployment.

    python -B scripts/verify_public_login.py https://your-site.example

No registration, credential retries, token replay or disk-backed cookie store.
Normal server-side login limits and revoked refresh-session records still apply.
"""

import getpass
import http.client as http
import json
import re
import ssl
import sys
import warnings
from contextlib import closing
from http.cookiejar import CookieJar
from urllib.request import Request

API = "/backend/api/v1"
COOKIES = {"careerproof_access", "careerproof_refresh"}
ROLES = {"student": "求职者端", "enterprise": "企业端"}
TIMEOUT = 12


class CheckFailed(Exception):
    """Only fixed diagnostics may be displayed, never request or response content."""


def check(ok, message):
    if not ok:
        raise CheckFailed(message)


def hostname(origin):
    match = re.fullmatch(r"https://([a-z0-9.-]+)(?::443)?/?", origin, re.I | re.ASCII)
    label = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
    check(
        match and all(map(label.fullmatch, match[1].lower().split("."))),
        "站点须为 HTTPS 根域名，使用标准端口。",
    )
    return match[1].lower()


def preflight(host, context):
    # Never follow the Location header. The only cleartext exchange is a bare GET.
    with closing(http.HTTPConnection(host, timeout=TIMEOUT)) as conn:
        conn.request("GET", "/")
        with conn.getresponse() as response:
            locations = response.headers.get_all("Location", [])
            check(
                response.status in (301, 302, 303, 307, 308)
                and len(locations) == 1
                and hostname(locations[0]) == host,
                "HTTP 首页未直接跳转到本站 HTTPS 首页。",
            )
    with closing(http.HTTPSConnection(host, timeout=TIMEOUT, context=context)) as conn:
        conn.request("GET", "/")
        with conn.getresponse() as response:
            check(response.status == 200, "HTTPS 首页无法直接访问。")


def check_cookies(headers, jar):
    seen = set()
    for raw in headers.get_all("Set-Cookie", []):
        pair, *attrs = raw.split(";")
        name = pair.partition("=")[0].strip()
        if name in COOKIES:
            flags = {attr.strip().lower() for attr in attrs}
            check(
                name not in seen and {"httponly", "secure"} <= flags,
                "登录 Cookie 缺少 Secure、HttpOnly 或存在重复。",
            )
            seen.add(name)
    active = {c.name for c in jar if c.name in COOKIES and c.secure and c.value and c.path == "/"}
    check(seen == COOKIES == active, "登录会话 Cookie 不完整。")


def api(host, context, jar, path, payload=None, *, signed_out=False):
    body = json.dumps(payload).encode() if payload is not None else None
    method = "POST" if path in ("/auth/login", "/auth/logout") else "GET"
    headers = {"Accept": "application/json", "Cache-Control": "no-store"}
    if method == "POST":
        headers["Origin"] = "https://" + host
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = Request("https://" + host + API + path, data=body, headers=headers, method=method)
    jar.add_cookie_header(request)
    with closing(http.HTTPSConnection(host, timeout=TIMEOUT, context=context)) as conn:
        conn.request(request.get_method(), request.selector, body, dict(request.header_items()))
        with conn.getresponse() as response:
            jar.extract_cookies(response, request)
            check(response.status == (401 if signed_out else 200), f"{path} 返回了意外状态。")
            if path == "/auth/login":
                check_cookies(response.headers, jar)
            data = json.loads(response.read(65536))
            check(
                isinstance(data, dict)
                and type(data.get("code")) is int
                and data["code"] == (4015 if signed_out else 0)
                and isinstance(data.get("data"), dict),
                f"{path} 响应不符合接口约定。",
            )
            return data["data"]


def prompt(role):
    with warnings.catch_warnings():
        # getpass may otherwise fall back to echoing input on a non-interactive terminal.
        warnings.simplefilter("error", getpass.GetPassWarning)
        label = ROLES[role] + "自有测试账号"
        return getpass.getpass(label + "邮箱 "), getpass.getpass(label + "密码 ")


def verify_public_login(origin, credentials=prompt):
    """credentials(role) supplies (email, password) in memory. Each role is tried once."""
    host = hostname(origin)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_default_certs()
    preflight(host, context)
    used = set()
    for role, label in ROLES.items():
        jar = CookieJar()
        email, password = credentials(role)
        check(email and "@" in email and password.strip(), "需要已有测试账号的邮箱和密码。")
        check(email.strip().lower() not in used, "两端须使用不同的测试账号。")
        used.add(email.strip().lower())
        try:
            login = api(host, context, jar, "/auth/login", {"email": email, "password": password})
            user = login.get("user")
            check(
                isinstance(user, dict)
                and isinstance(user.get("id"), str)
                and user["id"]
                and user.get("email") == email
                and user.get("role") == role
                and user.get("isActive") is True,
                f"{label}登录身份不匹配。",
            )
            session = api(host, context, jar, "/auth/session")
            check(
                session.get("authenticated") is True and session.get("hasRefreshSession") is True,
                f"{label}未建立完整会话。",
            )
            check(
                session.get("user") == user and api(host, context, jar, "/users/me") == user,
                f"{label}会话与登录身份不一致。",
            )
            check({c.name for c in jar} >= COOKIES, "退出前会话 Cookie 已缺失。")
        finally:
            if any(c.name in COOKIES for c in jar):
                api(host, context, jar, "/auth/logout")
                check(not any(c.name in COOKIES for c in jar), "退出后仍有登录 Cookie。")
        session = api(host, context, jar, "/auth/session")
        check(
            session.get("authenticated") is False
            and session.get("hasRefreshSession") is False
            and session.get("user", False) is None,
            f"{label}退出后会话仍有效。",
        )
        api(host, context, jar, "/users/me", signed_out=True)


def main(args):
    if len(args) != 1 or args[0] in ("-h", "--help"):
        print("用法  python -B scripts/verify_public_login.py https://your-site.example")
        return 0 if args in (["-h"], ["--help"]) else 2
    try:
        verify_public_login(args[0])
    except CheckFailed as exc:
        print(f"验收失败。{exc}", file=sys.stderr)
        return 1
    except (Exception, KeyboardInterrupt):
        print("验收未完成。请检查证书、连接、接口响应及终端输入。", file=sys.stderr)
        return 1
    print("通过。HTTPS 跳转、求职者端和企业端登录、Cookie、会话、身份及退出均已核对。")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
