FROM node:22-alpine
# git is used by the verifier to apply generated patches (`git apply`).
RUN apk add --no-cache git
ENV CI=true NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /workspace
COPY --chown=node:node package.json ./
COPY --chown=node:node src/ src/
COPY --chown=node:node test/ test/
RUN chown node:node /workspace
USER node
CMD ["npm", "test"]
