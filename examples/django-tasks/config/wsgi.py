import os

from django.core.wsgi import get_wsgi_application

from config.tracing import start_tracing

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")
# Before the app is made: the instrumentation adds a middleware to the settings. gunicorn loads
# this file in each worker, so each has its own exporter.
start_tracing()
application = get_wsgi_application()
