# ---- Web 控制台前端构建 ----
FROM node:22-alpine AS web

WORKDIR /web

COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY web/ ./
RUN npm run build

# ---- 运行镜像 ----
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY pyproject.toml README.md ./
COPY src ./src

RUN pip install --no-cache-dir uv \
    && uv pip install --system .

# Web 控制台静态资源，与 API 同源托管（仅在 WEB_ENABLED=true 时生效）
COPY --from=web /web/dist ./web

# 仅在 WEB_ENABLED=true 时监听（默认端口 8080）
EXPOSE 8080

# WEB_STATIC_DIR 未设置或为空（如 .env 中的 `WEB_STATIC_DIR=`）时使用镜像内置的控制台
CMD ["sh", "-c", "export WEB_STATIC_DIR=\"${WEB_STATIC_DIR:-/app/web}\" && exec stickerhub"]
