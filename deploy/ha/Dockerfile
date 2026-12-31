FROM python:3.11-slim-bookworm AS patroni
RUN pip install --no-cache-dir 'patroni[etcd3]==4.1.0' 'psycopg2-binary==2.9.10'

FROM postgres:17-bookworm
COPY --from=patroni /usr/local/ /usr/local/
COPY --chown=postgres:postgres --chmod=0444 patroni.yml /etc/patroni.yml
USER postgres
ENTRYPOINT ["/usr/local/bin/patroni", "/etc/patroni.yml"]
