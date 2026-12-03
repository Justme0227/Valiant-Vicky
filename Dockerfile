FROM node:20-alpine

# Fonts for the welcome card image (alpine ships with no fonts)
RUN apk add --no-cache font-noto

WORKDIR /usr/src/app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

EXPOSE 3000

CMD ["npm", "start"]
