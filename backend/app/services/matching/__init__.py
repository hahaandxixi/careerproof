"""Matching subpackage.

`snapshot` validates frozen job/material snapshots before a physical send or a
publication; `ledger` bridges the durable attempt services of one claimed run.
`app.services.analysis` re-exports both so existing imports stay unchanged.
"""
