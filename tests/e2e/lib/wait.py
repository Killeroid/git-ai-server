"""Polling helper. Tests wait on conditions with this, never with fixed sleeps."""

import time

import pytest


def wait_for(predicate, timeout=30, interval=0.5, message=""):
    """Return the first truthy value of `predicate()`, else fail the test with `message`."""
    deadline = time.monotonic() + timeout
    last_error = None
    while True:
        try:
            value = predicate()
            if value:
                return value
            last_error = None
        except Exception as error:  # noqa: BLE001 (a predicate may fail while what it polls is still starting)
            last_error = error
        if time.monotonic() >= deadline:
            detail = f" (last error: {last_error!r})" if last_error is not None else ""
            pytest.fail(
                f"timed out after {timeout}s: {message or 'condition not met'}{detail}",
                pytrace=False,
            )
        time.sleep(interval)
