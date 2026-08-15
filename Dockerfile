# Next.js 15 (app router, with a live /api route -- this is a node server, not
# a static export). `.next` is gitignored, so the build has to happen inside the
# image; `next build` needs devDependencies (typescript, tailwind, postcss),
# which the runtime stage then drops.

FROM node:20-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/next.config.ts ./next.config.ts
# Short links are written to /app/data/short-links.json at runtime. The compose
# volume mounts over this path; the directory just has to exist first.
RUN mkdir -p /app/data
EXPOSE 3000
# `next start` honours $PORT, which docker-compose.yml sets.
CMD ["npm", "start"]
