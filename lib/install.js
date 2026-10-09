import {createInstaller} from 'mqtt-interfaces-core';

export const SERVICE = 'tado2mqtt';
export const ENV_PREFIX = 'TADO2MQTT';

const installer = createInstaller({
    service: SERVICE,
    envPrefix: ENV_PREFIX,
    description: `${SERVICE} %i - tado cloud to MQTT bridge`,
    documentation: 'https://github.com/handijk/tado2mqtt',
    serviceExtra: [],
});

export const {unitFile, envFile, installService, uninstallService, handle} = installer;
