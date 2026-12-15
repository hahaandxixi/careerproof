"""Immutable source samples used for exact line and citation checks.

The three function bodies must remain byte-for-byte equal to the published
fixtures. Formatting them changes the approved snippet or its line numbers.
"""
# ruff: noqa: E501, UP038
import math


# These are the only functions an example can call. The anonymous reference must match.
def inventory_low_stock(items, threshold):
    if isinstance(threshold, bool) or not isinstance(threshold, int) or threshold <= 0:
        raise ValueError("threshold must be a positive integer")
    if not isinstance(items, (list, tuple)):
        raise TypeError("items must be a sequence")
    result = []
    for sku, qty in items:
        if not isinstance(sku, str) or not sku.strip():
            raise ValueError("sku must be a non-empty string")
        if isinstance(qty, bool) or not isinstance(qty, int) or qty < 0:
            raise ValueError("qty must be a non-negative integer")
        if qty < threshold:
            result.append(sku)
    return result


def total_paid_cents(orders):
    total = 0
    for order in orders:
        if order["status"] != "paid":
            continue
        cents = order["amount_cents"]
        if type(cents) is not int or cents < 0:
            raise ValueError("invalid amount")
        total += cents
    return total


def temperature_anomalies(samples, low, high):
    if (not isinstance(samples, (list, tuple)) or type(low) not in (int, float)
            or type(high) not in (int, float) or not (math.isfinite(low) and math.isfinite(high) and low < high)):
        raise ValueError("invalid samples or bounds")
    result = []
    for sensor_id, reading in samples:
        if not isinstance(sensor_id, str) or not sensor_id.strip():
            raise ValueError("sensor_id must be a non-empty string")
        if type(reading) not in (int, float) or not math.isfinite(reading):
            raise ValueError("reading must be a finite number")
        if reading < low or reading > high:
            result.append(sensor_id)
    return result
