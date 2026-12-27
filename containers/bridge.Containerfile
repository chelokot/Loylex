FROM docker.io/oven/bun:1.4.0-debian AS base
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*

FROM base AS python-packages
COPY src/bridge/telegram-account/requirements.txt /requirements.txt
RUN apt-get update && apt-get install -y --no-install-recommends python3-pip python3-setuptools python3-wheel
RUN pip install --no-build-isolation --no-deps --require-hashes --target /python-packages -r /requirements.txt

FROM base

WORKDIR /app

COPY --from=python-packages /python-packages /python-packages
COPY --chown=bun:bun src/bridge ./src/bridge
COPY --chown=bun:bun src/shared ./src/shared

USER bun

ENV PYTHONPATH=/python-packages
RUN echo '{"action":"check","calls":[{"method":"messages.sendMessage","params":{"peer":"@BotFather","message":"/start"}}]}' \
      | python3 src/bridge/telegram-account/client.py | grep -Fx '{"result": null}'
ENV LOYLEX_DATABASE_PATH=/data/bridge.sqlite
ENV LOYLEX_LEGACY_DATABASE_PATH=/legacy/loylex.sqlite
ENV LOYLEX_LISTEN_HOST=0.0.0.0
ENV LOYLEX_LISTEN_PORT=8787

EXPOSE 8787

CMD ["bun", "src/bridge/main.ts"]
