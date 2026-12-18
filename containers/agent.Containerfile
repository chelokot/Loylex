FROM quay.io/fedora/fedora:44

ARG BUN_VERSION=1.4.0
ARG CODEX_VERSION=0.172.0
ARG CODEX_WRAPPER_SHA256=40777b4155e19f2625bc39a74a94d7d24f84efe006dbdcc4a83fab25de8d7e79
ARG CODEX_LINUX_X64_SHA256=48a5ee5dba98c7745a48b8d72af84f91880fec5856269627328fd564f60d41a7
# Checked against the GPG-signed release manifest; see deploy/host/claude-code-2.1.311-audit.md.
ARG CLAUDE_CODE_VERSION=2.1.311
ARG CLAUDE_CODE_LINUX_X64_SHA256=86dc1fcc69498159eaf15f446613e847010f9036bfbbdffd4c49350be8489ada
ARG ANTIGRAVITY_VERSION=1.5.16
ARG ANTIGRAVITY_BUILD=1.5.16-5250855658717184
ARG ANTIGRAVITY_LINUX_X64_SHA512=3dee9f26e298156db673f6ce2a0f5dfed5b30006e04ceb9809c68070e7b717587b33a3da0f8bc2eda45af81a50bc8b14c82b28ae5832bcfe3e7fd49397117b31
# Reviewed 2026-09-07 against Cloudflare's signed Fedora 44 RPM.
ARG WARP_VERSION=2026.9.3927.0
ARG WARP_RELEASE=1.fc44
ARG WARP_RPM_SHA256=02ea2ade4cddcbfbc2e44ff84065faff307d892e5ff67dc8023e1d14869ffaae
ARG WARP_KEY_SHA256=0f37fc298c98e88ee3c0ee68c95b69f1dba9eb477abe3167e13982105911264d

RUN dnf install -y \
      bash-completion \
      bzip2 \
      clang \
      cmake \
      coreutils \
      cronie \
      curl \
      diffutils \
      fd-find \
      ffmpeg-free \
      file \
      findutils \
      gcc \
      gcc-c++ \
      gh \
      git \
      git-lfs \
      glibc-langpack-en \
      glibc-langpack-ru \
      ImageMagick \
      jq \
      make \
      nano \
      nodejs \
      npm \
      openssh-clients \
      patch \
      procps-ng \
      python3 \
      python3-pip \
      ripgrep \
      rsync \
      sqlite \
      sudo \
      tar \
      tmux \
      tree \
      unzip \
      util-linux \
      wget \
      which \
      xz \
      zip \
      zstd \
    && curl -fsSL -o /tmp/bun.zip \
      "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" \
    && unzip -q /tmp/bun.zip -d /tmp/bun \
    && install -m 0755 /tmp/bun/bun-linux-x64/bun /usr/local/bin/bun \
    && ln -s /usr/local/bin/bun /usr/local/bin/bunx \
    && mkdir -p /tmp/codex-install \
      /usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64 \
    && curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3 \
      -o /tmp/codex-install/codex-wrapper.tgz \
      "https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_VERSION}.tgz" \
    && curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3 \
      -o /tmp/codex-install/codex-linux-x64.tgz \
      "https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_VERSION}-linux-x64.tgz" \
    && printf '%s  %s\n' "${CODEX_WRAPPER_SHA256}" /tmp/codex-install/codex-wrapper.tgz | sha256sum --check - \
    && printf '%s  %s\n' "${CODEX_LINUX_X64_SHA256}" /tmp/codex-install/codex-linux-x64.tgz | sha256sum --check - \
    && tar -xzf /tmp/codex-install/codex-wrapper.tgz \
      --directory /usr/local/lib/node_modules/@openai/codex \
      --strip-components=1 --no-same-owner --no-same-permissions \
    && tar -xzf /tmp/codex-install/codex-linux-x64.tgz \
      --directory /usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64 \
      --strip-components=1 --no-same-owner --no-same-permissions \
    && chmod 0755 /usr/local/lib/node_modules/@openai/codex/bin/codex.js \
    && ln -s /usr/local/lib/node_modules/@openai/codex/bin/codex.js /usr/local/bin/codex \
    && test "$(node /usr/local/bin/codex --version)" = "codex-cli ${CODEX_VERSION}" \
    && curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3 \
      -o /tmp/claude \
      "https://downloads.claude.ai/claude-code-releases/${CLAUDE_CODE_VERSION}/linux-x64/claude" \
    && printf '%s  %s\n' "${CLAUDE_CODE_LINUX_X64_SHA256}" /tmp/claude | sha256sum --check - \
    && install -m 0755 /tmp/claude /usr/local/bin/claude \
    && test "$(/usr/local/bin/claude --version)" = "${CLAUDE_CODE_VERSION} (Claude Code)" \
    && mkdir -p /tmp/agy-install \
    && curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3 \
      -o /tmp/agy-install/cli_linux_x64.tar.gz \
      "https://storage.googleapis.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_BUILD}/linux-x64/cli_linux_x64.tar.gz" \
    && printf '%s  %s\n' "${ANTIGRAVITY_LINUX_X64_SHA512}" /tmp/agy-install/cli_linux_x64.tar.gz | sha512sum --check - \
    && tar -xzf /tmp/agy-install/cli_linux_x64.tar.gz -C /tmp/agy-install antigravity \
    && install -m 0755 /tmp/agy-install/antigravity /usr/local/bin/agy \
    && test "$(/usr/local/bin/agy --version)" = "${ANTIGRAVITY_VERSION}" \
    && curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 3 \
      -o /tmp/cloudflare-warp.rpm \
      "https://pkg.cloudflareclient.com/rpm/44/x86_64/cloudflare-warp-${WARP_VERSION}-${WARP_RELEASE}.x86_64.rpm" \
    && curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 3 \
      -o /tmp/cloudflare-warp-key.gpg \
      https://pkg.cloudflareclient.com/pubkey.gpg \
    && printf '%s  %s\n' "${WARP_RPM_SHA256}" /tmp/cloudflare-warp.rpm | sha256sum -c - \
    && printf '%s  %s\n' "${WARP_KEY_SHA256}" /tmp/cloudflare-warp-key.gpg | sha256sum -c - \
    && rpm --import /tmp/cloudflare-warp-key.gpg \
    && rpmkeys --checksig /tmp/cloudflare-warp.rpm \
    && dnf install -y /tmp/cloudflare-warp.rpm \
    && useradd --create-home --uid 1000 --shell /bin/bash loylex \
    && printf 'loylex ALL=(ALL) NOPASSWD: ALL\n' >/etc/sudoers.d/loylex \
    && chmod 0440 /etc/sudoers.d/loylex \
    && rm -rf /var/spool/cron \
    && ln -s /run/cron /var/spool/cron \
    && mkdir -p /memory /workspace /opt/loylex/app \
    && chown -R loylex:loylex /memory /workspace /opt/loylex \
    && dnf clean all \
    && rm -rf /tmp/bun /tmp/bun.zip /tmp/codex-install /tmp/claude /tmp/agy-install /tmp/cloudflare-warp.rpm /tmp/cloudflare-warp-key.gpg /root/.npm

RUN python3 -m pip install \
      --no-cache-dir \
      --disable-pip-version-check \
      --target /opt/loylex/python \
      "pybooru==4.2.2"

COPY --chown=root:root package.json bun.lock tsconfig.json /opt/loylex/app/
COPY --chown=root:root src /opt/loylex/app/src
COPY --chown=root:root AGENTS.md /opt/loylex/seed/AGENTS.md
COPY --chown=root:root instructions /opt/loylex/seed/instructions
COPY --chown=root:root skills /opt/loylex/seed/skills
COPY --chown=root:root memory-seed /opt/loylex/memory-seed
COPY --chmod=0755 containers/agent-entrypoint.sh /usr/local/bin/loylex-agent
COPY --chmod=0755 containers/warp-supervisor.sh /usr/local/bin/loylex-warp-supervisor
COPY --chmod=0755 containers/workspace-sync.sh /usr/local/bin/loylex-workspace-sync
COPY --chmod=0755 containers/loylex-warp /usr/local/bin/loylex-warp
COPY --chmod=0755 containers/loylex-cli /usr/local/bin/loylex

USER loylex
WORKDIR /workspace/Loylex

ENV CODEX_HOME=/home/loylex/.codex
ENV LANG=en_US.UTF-8
ENV LOYLEX_MEMORY_PATH=/memory
ENV LOYLEX_REPOSITORY_PATH=/workspace/Loylex
ENV LOYLEX_WARP_PROXY_PORT=40000
ENV PYTHONPATH=/opt/loylex/python
ENV PATH=/home/loylex/.local/bin:/usr/local/bin:/usr/bin

ENTRYPOINT ["loylex-agent"]
