# syntax = docker/dockerfile:1

# Node.js LTS line; the tag follows its latest patch release on every build.
ARG NODE_VERSION=24
FROM node:${NODE_VERSION}-slim AS base

LABEL fly_launch_runtime="Node.js"

# Node.js app lives here
WORKDIR /app

# Set production environment
ENV NODE_ENV="production"

# Install the exact production dependencies from the lockfile
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy application code
COPY . .

# Setup sqlite3 on a separate volume
RUN mkdir -p /data
VOLUME /data

# Start the server by default, this can be overwritten at runtime.
# Node runs directly (not through npm) so it receives the platform's stop signal
# and can finish in-flight requests before closing the database.
ENV PORT=8080
EXPOSE 8080
ENV DB_URL="/data/sqlite.db"
CMD [ "node", "disbox-server.js" ]
