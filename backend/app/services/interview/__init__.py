"""Interview practice subpackage.

`contracts` holds the pure prompt/validation layer that never touches a
database session; `app.services.interview_practice` keeps the orchestration and
re-exports every extracted name so existing imports stay unchanged.
"""
