# Runtime image — Node slim, no build step needed (no external deps).
# Node >= 22.5 is required: server/db.js uses node:sqlite (not in Node 20).
FROM node:22-slim

WORKDIR /app

# Copy only what the server needs (see .dockerignore for exclusions).
COPY server/ ./server/
COPY ui/ ./ui/

# Non-root user (Cloud Run best practice).
USER node

# Cloud Run injects PORT (default 8080). The server reads process.env.PORT.
ENV PORT=8080
EXPOSE 8080

# Seed the demo blueprint, then start the server.
CMD ["sh", "-c", "node server/seed.js && node server/index.js"]
