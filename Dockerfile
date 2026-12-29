# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS web
WORKDIR /app
RUN npm install --global pnpm@10.20.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
# Use the existing migration runner at startup so builds need no secrets.
RUN node node_modules/next/dist/bin/next build

FROM python:3.12-slim-bookworm
ENV NODE_ENV=production FLOW_SERVER_PYTHON=/usr/local/bin/python3 PYTHONDONTWRITEBYTECODE=1 FLOW_BROWSER_VIRTUAL_DISPLAY=1
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl wget gnupg git libatomic1 libstdc++6 xvfb xauth \
    && python -m pip install --no-cache-dir 'uav-downloader @ git+https://github.com/Alos21750/UAV-Downloader.git@8d3fdda8da310d0dc597991a0bb6b93961d2f7c7' 'playwright==1.66.1' 'curl-cffi==0.15.0' 'psutil==7.2.2' \
    && python -m playwright install --with-deps chrome \
    && useradd -m -u 10001 flow
COPY --from=web /usr/local/bin/node /usr/local/bin/node
COPY --from=web --chown=flow:flow /app /app
USER flow
EXPOSE 3000
CMD ["xvfb-run","-a","-s","-screen 0 1920x1080x24 -nolisten tcp","sh","-c","node --import tsx scripts/migrate.ts && exec node node_modules/next/dist/bin/next start --hostname 0.0.0.0"]
