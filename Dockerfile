FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY migrations ./migrations
COPY src ./src
COPY public ./public
USER node
# Migrating and seeding on boot is a demo convenience. In production, run them as a release step.
# `exec` lets SIGTERM reach Node, so in-flight requests can finish.
CMD ["sh", "-c", "node --import tsx src/db/cli.ts migrate && node --import tsx src/db/cli.ts seed && exec node --import tsx src/server.ts"]
