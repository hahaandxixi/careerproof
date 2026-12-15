"""Only synthetic, static evidence. No database or submitted program is run."""

from uuid import UUID

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.sql_conditions import assess_sql

TITLE = "设计活动和报名记录的关系表，防重且持久化"
SCHEMA = """CREATE TABLE activities(activity_id INTEGER PRIMARY KEY);
CREATE TABLE enrollments (
    student_id INTEGER NOT NULL,
    activity_id INTEGER NOT NULL,
    CONSTRAINT fk_activity FOREIGN KEY (activity_id) REFERENCES activities(activity_id),
    CONSTRAINT first_only UNIQUE(student_id,activity_id)
);
"""
INDEXED = SCHEMA.replace(",\n    CONSTRAINT first_only UNIQUE(student_id,activity_id)", "")
INDEX = "CREATE UNIQUE INDEX ix_pair ON enrollments(activity_id, student_id);"
WRITER = """def register(db, activity_id, student_id):
    db.execute('INSERT INTO enrollments(activity_id,student_id) VALUES (?,?)',
               (activity_id,student_id))
    db.commit()
"""
CALLER = """def append_row(connection, x, y):
    connection.execute('INSERT INTO enrollments VALUES (?, ?)', (y, x))

def sign_up(conn, activity_id, student_id):
    append_row(conn, y=student_id, x=activity_id)
    conn.commit()
"""


def _check(ddl=SCHEMA, code=WRITER, index="", title=TITLE):
    return assess_sql(
        title,
        [
            ProjectFileSnapshot("schema.sql", ddl),
            ProjectFileSnapshot("indexes.sql", index),
            ProjectFileSnapshot("writer.py", code),
        ],
        [],
    )


def _partial(hits, reason):
    assert hits and all(h.strength == "medium" for h in hits)
    assert reason in hits[0].explanation


def test_preexisting_nullable_fk_example_does_not_prove_duplicate_prevention():
    ddl = """CREATE TABLE events(id INTEGER PRIMARY KEY);
CREATE TABLE signups (
  event_id INTEGER REFERENCES events(id),
  member_id INTEGER NOT NULL,
  UNIQUE(event_id, member_id)
);
"""
    writer = """def save(conn, member_id, event_id):
    conn.execute("INSERT INTO signups VALUES (?, ?)", (event_id, member_id))
    conn.commit()
"""
    _partial(_check(ddl, writer), "非空")


@pytest.mark.parametrize(
    "change",
    [
        "student_id INTEGER",
        "student_id INTEGER NULL",
        "student_id INTEGER CHECK(student_id IS NOT NULL OR 1=1)",
        "student_id INTEGER /* NOT NULL */",
    ],
)
def test_null_is_not_excluded_by_a_unique_index_or_a_comment(change):
    _partial(_check(INDEXED.replace("student_id INTEGER NOT NULL", change), index=INDEX), "非空")


@pytest.mark.parametrize(
    "index",
    [
        "",
        INDEX.replace("UNIQUE ", ""),
        INDEX.replace("enrollments", "logs"),
        INDEX.replace("student_id", "student_name"),
        INDEX.replace("student_id", "activity_id"),
        INDEX.replace("student_id", "student_id,nonce"),
        INDEX.replace("student_id", "lower(student_id)"),
        INDEX.replace(";", " WHERE student_id > 0;"),
        f"-- {INDEX}",
        f"SELECT '{INDEX}';",
        INDEX + "\nDROP INDEX IF EXISTS ix_pair;",
    ],
)
def test_uniqueness_must_apply_to_the_whole_table_and_exact_pair(index):
    _partial(_check(INDEXED, index=index), "联合唯一")


def test_a_real_third_column_still_permits_duplicate_pairs():
    ddl = SCHEMA.replace("CONSTRAINT fk", "nonce INTEGER,\n    CONSTRAINT fk").replace(
        "UNIQUE(student_id,activity_id)", "UNIQUE(student_id,activity_id,nonce)"
    )
    _partial(_check(ddl), "联合唯一")
    assert _check(ddl, index=INDEX)[0].strength == "high"


def test_unreachable_python_index_is_not_a_constraint():
    setup = f"def setup(db):\n    if False:\n        db.execute({INDEX!r})\n"
    _partial(_check(INDEXED, setup + WRITER), "联合唯一")


@pytest.mark.parametrize(
    "change",
    [
        ("KEY (activity_id)", "KEY (student_id)"),
        ("REFERENCES activities(activity_id)", "REFERENCES activities(unrelated)"),
        ("INTEGER PRIMARY KEY", "INTEGER"),
    ],
)
def test_link_must_join_the_event_field_to_a_parent_key(change):
    _partial(_check(SCHEMA.replace(*change)), "外键")


def test_equivalent_index_and_implicit_column_order_preserve_exact_anchors():
    hits = _check(INDEXED, CALLER, "-- constraint\n" + INDEX)
    assert hits[0].strength == "high" and "上层提交" in hits[0].explanation
    assert {(h.file_path, h.line_start) for h in hits} == {
        ("schema.sql", 2),
        ("schema.sql", 1),
        ("indexes.sql", 2),
        ("writer.py", 2),
        ("writer.py", 6),
    }
    assert any(h.snippet == INDEX for h in hits)
    assert all("未执行" in h.explanation or "仅核对源码" in h.explanation for h in hits)


def test_registration_role_is_inferred_from_a_link_and_operation_not_a_table_substring():
    ddl = SCHEMA.replace("enrollments", "audience")
    code = WRITER.replace("enrollments", "audience")
    assert _check(ddl, code)[0].strength == "high"
    assert _check(ddl, code.replace("register", "record_like")) == []


@pytest.mark.parametrize(
    "change",
    [
        ("(activity_id,student_id))", "(student_id,activity_id))"),
        ("(activity_id,student_id))", "(activity_id,activity_id))"),
        ("(activity_id,student_id))", "(activity_id,99))"),
        ("(activity_id,student_id))", "(activity_id,))"),
        ("(activity_id,student_id) VALUES", "(student_id,activity_id) VALUES"),
        ("(activity_id,student_id) VALUES", "(other,student_id) VALUES"),
        ("(activity_id,student_id) VALUES", " VALUES"),
        ("(?,?)", "(?,NULL)"),
        ("(?,?)", "(?,?) ON CONFLICT DO UPDATE SET activity_id=NULL"),
    ],
)
def test_insert_columns_and_inputs_must_be_bound_in_the_same_order(change):
    _partial(_check(code=WRITER.replace(*change)), "参数")


def test_named_bindings_are_matched_by_placeholder_not_dictionary_order():
    named = WRITER.replace("(?,?)", "(:a, :s)").replace(
        "(activity_id,student_id))", '{"s": student_id, "a": activity_id})'
    )
    assert _check(code=named)[0].strength == "high"
    _partial(_check(code=named.replace(":a, :s", ":s, :a")), "参数")
    _partial(_check(code=named.replace(":a, :s", ":A, :s")), "参数")


@pytest.mark.parametrize(
    "before",
    [
        "return",
        "raise LookupError",
        "if True: return",
        "db.rollback()",
        "db.close()",
        "db = second",
        "del db",
        "assert False",
    ],
)
def test_unreachable_or_detached_commit_does_not_prove_persistence(before):
    _partial(_check(code=WRITER.replace("db.commit()", before + "\n    db.commit()")), "提交")


@pytest.mark.parametrize(
    "code",
    [
        WRITER.replace("db.execute", "return db.execute"),
        WRITER.replace("db.execute", "db = db.execute"),
        WRITER.replace("db.execute", "return\n    db.execute"),
        WRITER.replace("db.execute", "if False:\n        db.execute").replace(
            "    db.commit()", "        db.commit()"
        ),
        WRITER.replace("db.commit()", "other.commit()"),
        WRITER.replace("db.commit()", "db.rollback()"),
        WRITER.replace("def register", "def test_register"),
        "db = connect(':memory:')\n" + WRITER,
    ],
)
def test_dead_or_volatile_writes_do_not_count(code):
    _partial(_check(code=code), "提交")


@pytest.mark.parametrize(
    "change",
    [
        ("y=student_id, x=activity_id", "y=activity_id, x=student_id"),
        ("append_row(conn,", "append_row(other,"),
        ("conn.commit()", "other.commit()"),
        ("conn.commit()", "return\n    conn.commit()"),
        ("conn.commit()", "conn.rollback()\n    conn.commit()"),
        ("connection.execute", "connection.rollback()\n    connection.execute"),
        ("def append_row", "async def append_row"),
        ("def sign_up", "from other import append_row\n\ndef sign_up"),
        ("def sign_up", "def test_sign_up"),
    ],
)
def test_caller_and_helper_must_share_the_actual_parameters_and_connection(change):
    hits = _check(code=CALLER.replace(*change))
    assert hits and hits[0].strength == "medium"


def test_ambiguous_duplicate_table_definitions_do_not_replace_one_another():
    assert not _check(SCHEMA + INDEXED)


def test_guarded_handler_in_a_factory_binds_fields_of_the_same_request():
    code = """def factory(filename):
    @router.post('/enrollment')
    def register(payload, other):
        with closing(connect(filename)) as conn:
            if payload.activity_id not in activities():
                raise ValueError()
            cursor = conn.execute(
                "INSERT INTO enrollments VALUES (?,?) "
                "ON CONFLICT(student_id,activity_id) DO NOTHING",
                (payload.student_id, payload.activity_id))
            if cursor.rowcount == 0:
                raise ValueError()
            conn.commit()
    return router
"""
    assert _check(code=code)[0].strength == "high"
    for old, new in [
        ("payload.student_id", "payload.activity_id"),
        ("payload.student_id", "other.student_id"),
        ("payload.student_id", "payload.student_key"),
        ("CONFLICT(student_id,activity_id)", "CONFLICT(student_id)"),
        ("cursor.rowcount == 0", "cursor.rowcount > 0"),
        ("conn.commit()", "return\n            conn.commit()"),
        ("conn.commit()", "cursor.commit()"),
    ]:
        assert _check(code=code.replace(old, new))[0].strength == "medium"


def test_versions_and_reference_material_cannot_complete_the_index():
    req = RequirementInput(UUID(int=5), TITLE, "SQL", 4)
    files = [
        ProjectFileSnapshot(f"{UUID(int=1)}/schema.sql", INDEXED),
        ProjectFileSnapshot(f"{UUID(int=1)}/writer.py", WRITER),
    ]
    other = ProjectFileSnapshot(f"{UUID(int=2)}/index.sql", INDEX)
    ref = ProjectFileSnapshot(f"{UUID(int=1)}/reference.sql", INDEX)
    item = match_candidate([req], [], [*files, other], reference_files=[ref]).items[0]
    assert item.verdict == "partial" and "联合唯一" in item.explanation
    assert item.evidence.file_path == files[0].path
