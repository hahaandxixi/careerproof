import asyncio, tempfile, sqlite3
from contextlib import closing
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import httpx
import judge_budget as g

class Stub:
    calls = 0
    async def post(self, url, **opts):
        self.calls += 1
        assert not opts["follow_redirects"]
        return httpx.Response(200, json={"usage": {"prompt_tokens": 1000, "completion_tokens": 100}})
def stats():
    with closing(g.db()) as c:
        return c.execute('select count(*),sum(amount) from charges').fetchone()
def call(**spec):
    req = {'model':'deepseek-flash','max_tokens':6000,'tools':[{'type':'function'}],**spec}
    return asyncio.run(g.metered_post(stub,g.URL,headers={},json=req)).status_code

with tempfile.TemporaryDirectory() as t:
    stub=Stub()
    g.LEDGER=Path(t)/'budget.db'
    assert call()==402 and not g.LEDGER.exists()
    with closing(sqlite3.connect(g.LEDGER)) as c: c.execute(g.SCHEMA)
    assert call(model='other')==402 and call(max_tokens=6001)==402 and call(tools=[{'type':'web_search'}])==402
    assert stub.calls==0
    assert call()==200 and stats()==(1,2900)
    with ThreadPoolExecutor(12) as e: ids=list(e.map(lambda _:g.reserve(),range(18)))
    keep=[x for x in ids if x]
    assert len(keep)==8 and stats()==(9,18_002_900)
    assert call()==402 and stub.calls==1
    g.settle(keep[0],{'prompt_tokens':0,'completion_tokens':0})
    assert call()==402
    g.settle(keep[0],{'prompt_tokens':1,'completion_tokens':100})
    assert call()==200
    g.settle(keep[0],{'prompt_tokens':1,'completion_tokens':0})
    assert stats()==(10,7*g.HOLD + 902+5800)
    print('OK missing, model, cap, tool, 18-way reservation, restart, settlement, no double refund')
