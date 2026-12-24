# BillOiy web (Flask + SQLite) for Railway. Desktop (Rust / pywebview) is not included.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    WEB_HOST_MODE=1 \
    CANE_DATA_DIR=/data

WORKDIR /srv
COPY requirements-web.txt .
RUN pip install --no-cache-dir -r requirements-web.txt gunicorn==23.*

COPY passenger_wsgi.py .
COPY app ./app
RUN rm -rf app/src

# One worker only: SQLite file + in-process request lock must not be shared across processes.
# Long timeout: large Excel imports can take minutes.
# Long request line: several percent-encoded Thai station names in one filter exceed the 4094 default.
CMD gunicorn passenger_wsgi:application --bind 0.0.0.0:${PORT:-8000} --workers 1 --threads 8 --timeout 300 --limit-request-line 8190 --access-logfile -
