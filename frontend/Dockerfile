FROM node:22-bookworm-slim AS build
WORKDIR /app

RUN npm install -g pnpm@10

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

FROM nginx:1.27-alpine AS runtime
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
# 构建上下文里的文件可能带 700 权限（NAS 上 git 检出），需保证 nginx worker 可读
RUN chmod -R a+rX /usr/share/nginx/html
EXPOSE 80
