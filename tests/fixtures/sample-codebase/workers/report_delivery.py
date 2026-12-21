"""Deliver reports while respecting temporary failures and API rate limits."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import random
import time
from typing import Callable, Protocol


MAX_RETRY_DELAY_SECONDS = 10.0


class Response(Protocol):
    status_code: int
    headers: dict[str, str]


class ReportTransport(Protocol):
    def send(self, report_id: str) -> Response: ...


@dataclass(frozen=True)
class DeliveryPolicy:
    max_attempts: int = 5
    base_delay_seconds: float = 0.2
    max_delay_seconds: float = MAX_RETRY_DELAY_SECONDS


def backoff_seconds(
    retry_number: int,
    policy: DeliveryPolicy,
    random_value: Callable[[], float] = random.random,
) -> float:
    """Calculate capped exponential backoff with full jitter."""
    cap = min(policy.max_delay_seconds, policy.base_delay_seconds * (2**retry_number))
    return cap * min(1.0, max(0.0, random_value()))


def retry_after_seconds(value: str | None, now: datetime | None = None) -> float | None:
    """Parse Retry-After seconds or an RFC-compatible HTTP date."""
    if value is None:
        return None
    try:
        return max(0.0, float(value))
    except ValueError:
        try:
            retry_at = parsedate_to_datetime(value)
        except (TypeError, ValueError):
            return None
        current = now or datetime.now(timezone.utc)
        return max(0.0, (retry_at - current).total_seconds())


def publish_with_retry(
    report_id: str,
    transport: ReportTransport,
    policy: DeliveryPolicy = DeliveryPolicy(),
    sleep: Callable[[float], None] = time.sleep,
) -> Response:
    """Retry report delivery for HTTP 429 and temporary server failures."""
    response: Response | None = None
    for attempt in range(policy.max_attempts):
        response = transport.send(report_id)
        retryable = response.status_code == 429 or response.status_code >= 500
        if not retryable or attempt + 1 == policy.max_attempts:
            return response
        server_delay = retry_after_seconds(response.headers.get("retry-after"))
        sleep(server_delay if server_delay is not None else backoff_seconds(attempt, policy))
    assert response is not None
    return response
