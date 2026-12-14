## Builder
FROM node:24.13.1-alpine AS builder

WORKDIR /src

# matrix-js-sdk is a git dependency; node:alpine ships no git, so npm ci
# cannot fetch it without this. Its prepare script also runs `yarn build`
# (even though the wally-dist branch ships a prebuilt lib/), so enable
# corepack's yarn shim too.
RUN apk add --no-cache git && corepack enable

COPY .npmrc package.json package-lock.json /src/
RUN npm ci
COPY . /src/
ENV NODE_OPTIONS=--max_old_space_size=4096
RUN npm run build


## App
FROM nginx:1.29.8-alpine

COPY --from=builder /src/dist /app
COPY --from=builder /src/docker-nginx.conf /etc/nginx/conf.d/default.conf

RUN rm -rf /usr/share/nginx/html \
  && ln -s /app /usr/share/nginx/html
