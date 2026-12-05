# Postgres 16 with pgvector (similarity) and PostGIS (locations).
# Based on the pgvector image because its Debian release is still served by the
# PostgreSQL apt repository; PostGIS is added from that repository.
FROM pgvector/pgvector:pg16
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-16-postgis-3 \
 && rm -rf /var/lib/apt/lists/*
