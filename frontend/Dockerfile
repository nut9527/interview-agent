ARG DOCKER_REGISTRY=public.ecr.aws/docker/library
ARG DIST_SOURCE=compiled
ARG NGINX_IMAGE=${DOCKER_REGISTRY}/nginx:1.27-alpine

FROM ${DOCKER_REGISTRY}/node:22.14.0-alpine AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN corepack pnpm install --frozen-lockfile
COPY . .
RUN VITE_API_BASE_URL= corepack pnpm build

# Compose 从源码构建。CI 传入经类型检查和生产构建的 dist，与浏览器验收使用相同文件。
FROM scratch AS compiled
COPY --from=build /app/dist/ /

FROM ${DIST_SOURCE} AS artifact
FROM ${NGINX_IMAGE}
COPY --from=artifact / /usr/share/nginx/html/
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
