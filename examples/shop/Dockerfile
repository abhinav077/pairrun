# The shop as a container image. docker-compose.yml builds and runs it.

FROM node:24-alpine AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Then drop what the running app never uses: the build cache, and Playwright,
# which `npm prune` keeps because Next.js lists it as an optional peer.
RUN npm run build \
  && npm prune --omit=dev \
  && rm -rf .next/cache node_modules/@playwright node_modules/playwright node_modules/playwright-core

FROM node:24-alpine
WORKDIR /app
# No npm "new version available" notices in the container's logs.
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 NPM_CONFIG_UPDATE_NOTIFIER=false PORT=3000
# The built app, plus what `npm run seed` needs: the migrations, the script and
# the files it imports (Node runs the TypeScript directly).
COPY --from=build /app/package.json /app/package-lock.json /app/next.config.ts ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/drizzle ./drizzle
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/src ./src
USER node
EXPOSE 3000
CMD ["npm", "start"]
