FROM node:22-alpine
WORKDIR /workspace
COPY package.json ./
COPY src/ src/
COPY test/ test/
USER node
CMD ["npm", "test"]
