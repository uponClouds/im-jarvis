FROM node:22-bookworm-slim

RUN ["apt-get", "update"]
RUN ["apt-get", "install", "--yes", "--no-install-recommends", "ca-certificates"]
RUN ["find", "/var/lib/apt/lists", "-mindepth", "1", "-delete"]
RUN ["npm", "install", "--global", "@openai/codex@0.162.1"]
RUN ["npm", "cache", "clean", "--force"]

COPY . /probe/build

ENTRYPOINT ["node", "/probe/build/probes/p11-linux-rootless-docker/container-worker.js"]
