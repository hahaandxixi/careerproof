"""Record actual model calls, including responses rejected by validation."""
from app.models.analysis import AiUsageLog


def add_usage(session, provider, task):
    for record in getattr(provider, "usage_records", []):
        if record.usage_present:
            usage = record.usage
            session.add(AiUsageLog(
                analysis_task_id=task.id, request_seq=record.seq, model=provider.model,
                input_tokens=usage.input_tokens, output_tokens=usage.output_tokens,
                cache_hit_tokens=usage.cache_hit_tokens, latency_ms=usage.latency_ms,
                unit_price_snapshot={"provider": provider.name, "priceVerified": False},
            ))
