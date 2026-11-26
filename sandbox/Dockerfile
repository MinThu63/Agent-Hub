# Agent Hub sandbox: where agents run their tools. One container per agent; it sees only its own worktree
# (mounted at /work) and has no network except Claude's API, through the allow-list proxy (proxy.mjs).
FROM node:22-bookworm-slim

ARG SDK_VERSION=0.3.326
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 python3-venv bash ripgrep procps \
 && rm -rf /var/lib/apt/lists/*

# The same Claude Code build the Agent SDK uses on the host (its Linux variant).
RUN mkdir -p /opt/claude && cd /opt/claude && npm init -y >/dev/null \
 && npm install --omit=dev --no-audit --no-fund "@anthropic-ai/claude-agent-sdk-linux-x64@${SDK_VERSION}" \
 && ln -s /opt/claude/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude /usr/local/bin/claude \
 && claude --version

COPY proxy.mjs /opt/proxy.mjs

# git inside the sandbox can't reach the project's history (it lives on the host); Agent Hub saves the work itself.
RUN git config --system safe.directory '*'
ENV CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 HOME=/home/node
USER node
WORKDIR /work
LABEL agenthub.sandbox=1
