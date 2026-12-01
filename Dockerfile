FROM node:22-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV DATABASE_PATH=/var/data/fantacalcio.sqlite

COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/src/server ./src/server
COPY --from=build /app/dist ./dist

EXPOSE 3000
CMD ["npm", "start"]
