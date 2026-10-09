FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
# --ignore-scripts: no native add-ons are needed
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY index.js config.js ./
COPY lib/ ./lib/

# config only via environment (TADO2MQTT_*, see README), e.g.
#   -e TADO2MQTT_MQTT_URL=mqtt://broker
# the login happens while running: the url and the code are in the log and on
# <name>/status/login until someone approves them
ENV NODE_ENV=production \
    TADO2MQTT_MQTT_URL=mqtt://localhost \
    TADO2MQTT_NAME=tado \
    TADO2MQTT_STATE_DIR=/data \
    TADO2MQTT_VERBOSITY=info

# tokens.json and budget.json live here: mount a volume, or log in again after every restart
RUN mkdir /data && chown node:node /data
VOLUME /data

USER node

ENTRYPOINT ["node", "index.js"]
