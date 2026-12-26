"""Per-site lifetime Flash allowance. Amounts in micro-CNY, rounded up at peak rates."""
import sqlite3
from contextlib import closing
from pathlib import Path

import httpx

LEDGER = Path('/var/lib/jiepin/billing/flash.sqlite')
LIMIT = 20_000_000
# Reserve more than 1 Mi context and 6000 output each time before touching the network.
HOLD = 2_250_000
URL = 'https://api.deepseek.com/chat/completions'
SCHEMA = """CREATE TABLE charges (
 id INTEGER PRIMARY KEY, utc TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 amount INTEGER NOT NULL CHECK (amount>=0), prompt INTEGER, completion INTEGER,
 CHECK ((prompt IS NULL) = (completion IS NULL)))"""


def db():
    return sqlite3.connect(LEDGER.as_uri()+'?mode=rw', uri=True, timeout=3)


def reserve():
    with closing(db()) as conn, conn:
        conn.execute('BEGIN IMMEDIATE')
        cost = conn.execute('SELECT coalesce(sum(amount),0) FROM charges').fetchone()[0]
        if cost + HOLD > LIMIT:
            return None
        return conn.execute('INSERT INTO charges(amount) VALUES(?)', (HOLD,)).lastrowid


def settle(row, usage):
    if not isinstance(usage, dict):
        return
    inp, out = usage.get('prompt_tokens'), usage.get('completion_tokens')
    if type(inp) is not int or type(out) is not int or inp < 1 or out < 0:
        return
    if usage.get('total_tokens', inp + out) != inp + out:
        return
    amount = inp * 2 + out * 8 + 100
    if amount > HOLD:
        amount = LIMIT
    with closing(db()) as conn, conn:
        conn.execute('UPDATE charges SET amount=?,prompt=?,completion=? WHERE id=? AND prompt IS NULL',
                     (amount, inp, out, row))


async def metered_post(client, url, *, headers, json):
    valid = (url == URL and json.get('model') == 'deepseek-flash'
             and type(json.get('max_tokens')) is int and 0 < json['max_tokens'] <= 6000
             and not json.get('stream') and json.get('n', 1) == 1
             and all(tool.get('type') == 'function' for tool in json.get('tools', [])))
    try:
        row = reserve() if valid else None
    except sqlite3.Error:
        row = None
    if row is None:
        return httpx.Response(402, request=httpx.Request('POST', URL), json={'error':{'code':'site_budget'}})
    # A failed connection or incomplete receipt retains the entire hold.
    response = await client.post(url, headers=headers, json=json, follow_redirects=False)
    if response.status_code == 200:
        try:
            data = response.json()
            if isinstance(data, dict):
                settle(row, data.get('usage'))
        except (ValueError, sqlite3.Error):
            pass
    return response


if __name__ == '__main__':
    # Initial creation is an explicit deployment step, never implicit on restart.
    LEDGER.touch(mode=0o600, exist_ok=False)
    with closing(db()) as conn, conn:
        conn.execute(SCHEMA)
