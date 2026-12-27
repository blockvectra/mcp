FROM node:24.24.0-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY src ./src

CMD ["node", "src/cli.js"]
