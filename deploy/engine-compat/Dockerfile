# syntax=docker/dockerfile:1
# The build context is the repository root because the compatibility layer
# imports the hub's own contract types, which is what makes a mismatch fail at
# compile time instead of at runtime.
FROM node:22-alpine AS build
WORKDIR /src
RUN npm install --no-save typescript@5.9.3 @types/node@22 openai@7.51.0
COPY server/src ./server/src
COPY deploy/engine-compat ./deploy/engine-compat
RUN ./node_modules/.bin/tsc -p deploy/engine-compat/tsconfig.json

FROM node:22-alpine
# The compiled layer uses only the Node standard library.
COPY --from=build /src/deploy/engine-compat/dist/deploy/engine-compat/ /opt/engine-compat/
ENV NODE_ENV=production
EXPOSE 8888
CMD ["node", "/opt/engine-compat/compat.js"]
