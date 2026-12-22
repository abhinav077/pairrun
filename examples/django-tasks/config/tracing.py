"""OpenTelemetry for this app: its requests and its database queries, each with the line of
this app's code behind it.

The standard instrumentation says *what* ran; `AppLines` and `ViewLineMiddleware` add *where*, in
OpenTelemetry's own attributes (`code.stacktrace`, `code.file.path`, `code.line.number`,
`code.function.name`). pairrun reads them to name the line behind a finding, and so can any other
tool. Where the spans go comes from the environment (OTEL_EXPORTER_OTLP_ENDPOINT): pairrun sets it,
and without it there's no tracing.
"""

import inspect
import os
import sys
from pathlib import Path

from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.django import DjangoInstrumentor
from opentelemetry.instrumentation.psycopg import PsycopgInstrumentor
from opentelemetry.sdk.trace import SpanProcessor, TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

APP_DIR = str(Path(__file__).resolve().parent.parent) + os.sep


def is_app_file(path):
    return path.startswith(APP_DIR) and "site-packages" not in path and path != __file__


class AppLines(SpanProcessor):
    """Puts this app's own stack frames on every client span (a query), innermost first."""

    def on_start(self, span, parent_context=None):
        if span.kind is not trace.SpanKind.CLIENT:
            return
        lines = []
        frame = sys._getframe(1)
        while frame is not None and len(lines) < 8:
            if is_app_file(frame.f_code.co_filename):
                lines.append(f'File "{frame.f_code.co_filename}", line {frame.f_lineno}')
            frame = frame.f_back
        if lines:
            span.set_attribute("code.stacktrace", "\n".join(lines))


class ViewLineMiddleware:
    """Puts the view's file, line and name on the request's span."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        return self.get_response(request)

    def process_view(self, request, view, args, kwargs):
        view = inspect.unwrap(getattr(view, "view_class", view))
        code = getattr(view, "__code__", None)
        if code is not None and is_app_file(code.co_filename):
            span = trace.get_current_span()
            span.set_attribute("code.file.path", code.co_filename)
            span.set_attribute("code.line.number", code.co_firstlineno)
            span.set_attribute("code.function.name", view.__qualname__)


def start_tracing():
    if "OTEL_EXPORTER_OTLP_ENDPOINT" not in os.environ:
        return
    provider = TracerProvider()
    provider.add_span_processor(AppLines())
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    trace.set_tracer_provider(provider)
    DjangoInstrumentor().instrument()
    PsycopgInstrumentor().instrument()
