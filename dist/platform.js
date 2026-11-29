import mqtt from 'mqtt';
import { MatterBridge } from './matter.js';
export class UniversalTasmotaPlatform {
    log;
    config;
    api;
    Service;
    Characteristic;
    client;
    accessories = [];
    weatherTemp = 24;
    lastWeatherFetch = 0;
    matterBridge;
    constructor(log, config, api) {
        this.log = log;
        this.config = config;
        this.api = api;
        this.Service = this.api.hap.Service;
        this.Characteristic = this.api.hap.Characteristic;
        if (!this.config.devices || !Array.isArray(this.config.devices) || this.config.devices.length === 0) {
            this.log.warn('No devices configured. Plugin inactive.');
            return;
        }
        this.initMQTT();
        this.api.on('didFinishLaunching', () => {
            this.log.info('IRHVAC platform ready');
            void this.discoverDevices().catch((error) => {
                this.log.error(`Platform discovery failed: ${String(error)}`);
            });
        });
        this.api.on('shutdown', () => {
            void this.matterBridge?.stop().catch((error) => {
                this.log.error(`Matter bridge shutdown failed: ${String(error)}`);
            });
        });
    }
    // -------------------------
    // MQTT INIT
    // -------------------------
    initMQTT() {
        const mqttConfig = this.config.mqtt || {};
        const broker = mqttConfig.url || 'mqtt://127.0.0.1:1883';
        const username = mqttConfig.username;
        const password = mqttConfig.password;
        const clientId = `homebridge_${Math.random().toString(16).slice(2, 10)}`;
        this.log.debug('MQTT connecting...');
        this.log.debug(`Broker: ${broker}`);
        this.client = mqtt.connect(broker, {
            clientId,
            keepalive: 10,
            reconnectPeriod: 1000,
            connectTimeout: 30000,
            clean: true,
            username,
            password,
            rejectUnauthorized: false,
        });
        this.client.on('connect', () => {
            this.log.info('MQTT connected');
        });
        this.client.on('message', (topic, message) => {
            const msg = message.toString();
            this.log.debug(`MQTT RX topic=${topic} payload=${msg}`);
            let json;
            try {
                json = JSON.parse(msg);
            }
            catch {
                json = undefined;
            }
            for (const accessory of this.accessories) {
                const device = this.config.devices.find((d) => d.name === accessory.displayName);
                if (!device) {
                    continue;
                }
                const service = accessory.getService(this.Service.HeaterCooler);
                if (!service) {
                    continue;
                }
                const state = service.__state;
                if (!state) {
                    continue;
                }
                // =====================================================
                // IR RECEIVE -> HOMEKIT STATE SYNC
                // =====================================================
                if (device.topicReceiveIR &&
                    topic === device.topicReceiveIR) {
                    const hvac = json?.IrReceived?.IRHVAC;
                    // STRICT VALIDATION
                    if (!hvac) {
                        continue;
                    }
                    if (hvac.Vendor !== device.vendor ||
                        hvac.Model !== device.model) {
                        continue;
                    }
                    if (hvac.Power !== 'On' &&
                        hvac.Power !== 'Off') {
                        continue;
                    }
                    if (typeof hvac.Temp !== 'number') {
                        continue;
                    }
                    this.log.debug(`${device.name} synced from physical remote`);
                    state.power = hvac.Power === 'On';
                    state.mode =
                        hvac.Mode === 'Cool'
                            ? this.Characteristic.TargetHeaterCoolerState.COOL
                            : this.Characteristic.TargetHeaterCoolerState.AUTO;
                    let receivedTemp = hvac.Temp;
                    if (receivedTemp < 16) {
                        receivedTemp = 16;
                    }
                    if (receivedTemp > 30) {
                        receivedTemp = 30;
                    }
                    if (hvac.Power !== 'Off') {
                        state.temp = receivedTemp;
                    }
                    if (hvac.FanSpeed === 'Low') {
                        state.fan = 20;
                    }
                    else if (hvac.FanSpeed === 'Medium') {
                        state.fan = 50;
                    }
                    else if (hvac.FanSpeed === 'High') {
                        state.fan = 80;
                    }
                    else {
                        state.fan = 100;
                    }
                    state.swing =
                        hvac.SwingV === 'On'
                            ? this.Characteristic.SwingMode.SWING_ENABLED
                            : this.Characteristic.SwingMode.SWING_DISABLED;
                    if (hvac.Econo === 'On' || hvac.Econo === 'Off') {
                        state.econo = hvac.Econo === 'On';
                    }
                    void this.syncMatterForService(service);
                    // POWER
                    service.updateCharacteristic(this.Characteristic.Active, hvac.Power === 'On'
                        ? this.Characteristic.Active.ACTIVE
                        : this.Characteristic.Active.INACTIVE);
                    // MODE
                    let hkMode = this.Characteristic.TargetHeaterCoolerState.AUTO;
                    if (hvac.Mode === 'Cool') {
                        hkMode =
                            this.Characteristic.TargetHeaterCoolerState.COOL;
                    }
                    service.updateCharacteristic(this.Characteristic.TargetHeaterCoolerState, hkMode);
                    let currentState = this.Characteristic.CurrentHeaterCoolerState.IDLE;
                    if (hvac.Power === 'Off') {
                        currentState =
                            this.Characteristic.CurrentHeaterCoolerState.INACTIVE;
                    }
                    else if (hvac.Mode === 'Cool') {
                        currentState =
                            this.Characteristic.CurrentHeaterCoolerState.COOLING;
                    }
                    service.updateCharacteristic(this.Characteristic.CurrentHeaterCoolerState, currentState);
                    // TEMP
                    service.updateCharacteristic(this.Characteristic.CoolingThresholdTemperature, receivedTemp);
                    service.updateCharacteristic(this.Characteristic.HeatingThresholdTemperature, receivedTemp);
                    // FAN
                    let fan = 100;
                    if (hvac.FanSpeed === 'Low') {
                        fan = 20;
                    }
                    else if (hvac.FanSpeed === 'Medium') {
                        fan = 50;
                    }
                    else if (hvac.FanSpeed === 'High') {
                        fan = 80;
                    }
                    service.updateCharacteristic(this.Characteristic.RotationSpeed, fan);
                    // SWING
                    service.updateCharacteristic(this.Characteristic.SwingMode, hvac.SwingV === 'On'
                        ? this.Characteristic.SwingMode.SWING_ENABLED
                        : this.Characteristic.SwingMode.SWING_DISABLED);
                    service.updateCharacteristic(this.Characteristic.LockPhysicalControls, state.econo
                        ? this.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED
                        : this.Characteristic.LockPhysicalControls.CONTROL_LOCK_DISABLED);
                    continue;
                }
                // =====================================================
                // MQTT TEMPERATURE SENSOR
                // =====================================================
                if (!device.temperatureTopic) {
                    continue;
                }
                if (topic !== device.temperatureTopic) {
                    continue;
                }
                const temp = parseFloat(msg);
                if (isNaN(temp)) {
                    this.log.warn(`Invalid temperature payload: ${msg}`);
                    continue;
                }
                service.__currentTemp = temp;
                service.updateCharacteristic(this.Characteristic.CurrentTemperature, temp);
                void this.syncMatterForService(service);
                this.log.info(`${device.name} sensor temp updated: ${temp}°C`);
            }
        });
        this.client.on('error', (err) => {
            this.log.error('MQTT error:', err.message);
        });
        this.client.on('close', () => {
            this.log.warn('MQTT disconnected');
        });
    }
    configureAccessory(accessory) {
        this.log.info(`Loaded cached accessory: ${accessory.displayName}`);
        this.accessories.push(accessory);
    }
    // -------------------------
    // WEATHER FETCH + PUSH
    // -------------------------
    async updateWeatherAndPush(service) {
        this.log.debug('WEATHER: updateWeatherAndPush() called');
        const now = Date.now();
        if (now - this.lastWeatherFetch < 5 * 60 * 1000) {
            this.log.debug('WEATHER: skipped (cached)');
            return;
        }
        const lat = this.config.latitude ?? 40.7128;
        const lon = this.config.longitude ?? -74.0060;
        this.log.debug(`WEATHER: lat=${lat} lon=${lon}`);
        const url = `https://api.open-meteo.com/v1/forecast` +
            `?latitude=${lat}&longitude=${lon}&current=temperature_2m`;
        this.log.debug(`WEATHER URL: ${url}`);
        try {
            this.log.debug('WEATHER: fetching...');
            const res = await fetch(url);
            this.log.debug(`WEATHER: response status=${res.status}`);
            const json = (await res.json());
            this.log.debug(`WEATHER RAW: ${JSON.stringify(json)}`);
            const temp = json?.current?.temperature_2m;
            this.log.debug(`WEATHER TEMP PARSED: ${temp}`);
            if (typeof temp === 'number') {
                this.weatherTemp = temp;
                this.lastWeatherFetch = now;
                this.log.info(`Weather updated: ${this.weatherTemp}°C`);
                service.updateCharacteristic(this.Characteristic.CurrentTemperature, this.weatherTemp);
                void this.syncMatterForService(service);
                this.log.debug('WEATHER: characteristic updated');
            }
        }
        catch (err) {
            this.log.error(`WEATHER ERROR: ${err}`);
            this.log.warn('Weather fetch failed, using cached value');
        }
    }
    // -------------------------
    // DEVICE DISCOVERY
    // -------------------------
    async discoverDevices() {
        const devices = this.config.devices || [];
        const irTopic = this.config.mqtt?.topicPublish || 'cmnd/Dressing_table/IRHVAC';
        const matterDevices = [];
        for (const device of devices) {
            const uuid = this.api.hap.uuid.generate(device.name);
            let accessory = this.accessories.find(acc => acc.UUID === uuid);
            if (accessory) {
                this.log.info(`Using cached accessory: ${device.name}`);
            }
            else {
                this.log.info(`Creating new accessory: ${device.name}`);
                accessory = new this.api.platformAccessory(device.name, uuid);
                this.api.registerPlatformAccessories('homebridge-universal-tasmota-irhvac', 'UniversalTasmotaIRHVAC', [accessory]);
            }
            (accessory.getService(this.Service.AccessoryInformation) ||
                accessory.addService(this.Service.AccessoryInformation))
                .setCharacteristic(this.Characteristic.Manufacturer, device.manufacturer || 'Tasmota')
                .setCharacteristic(this.Characteristic.Model, device.model ?? '1')
                .setCharacteristic(this.Characteristic.SerialNumber, device.serial || '000')
                .setCharacteristic(this.Characteristic.FirmwareRevision, device.version || '1.0');
            let service = accessory.getService(this.Service.HeaterCooler);
            if (!service) {
                service = accessory.addService(this.Service.HeaterCooler);
            }
            const state = {
                power: false,
                mode: this.Characteristic.TargetHeaterCoolerState.COOL,
                temp: 24,
                fan: 50,
                swing: this.Characteristic.SwingMode.SWING_DISABLED,
                econo: false,
                currentTemp: undefined,
            };
            service.__state = state;
            const syncMatter = () => {
                void this.matterBridge?.sync(device.name, {
                    power: state.power,
                    mode: state.mode === this.Characteristic.TargetHeaterCoolerState.AUTO ? 'auto' : 'cool',
                    temp: state.temp,
                    fan: state.fan,
                    swing: state.swing === this.Characteristic.SwingMode.SWING_ENABLED,
                    eco: state.econo,
                    currentTemp: service.__currentTemp ?? this.weatherTemp,
                });
            };
            this.updateWeatherAndPush(service);
            if (device.temperatureTopic && this.client) {
                this.log.info(`Subscribing temp topic for ${device.name}: ${device.temperatureTopic}`);
                this.client.subscribe(device.temperatureTopic);
            }
            if (device.topicReceiveIR && this.client) {
                this.log.info(`Subscribing IR topic for ${device.name}: ${device.topicReceiveIR}`);
                this.client.subscribe(device.topicReceiveIR);
            }
            const getFan = () => {
                if (state.fan <= 20)
                    return "Low";
                if (state.fan <= 60)
                    return "Medium";
                if (state.fan <= 90)
                    return "High";
                return "Auto";
            };
            const getMode = () => {
                if (state.mode === this.Characteristic.TargetHeaterCoolerState.COOL) {
                    return "Cool";
                }
                if (state.mode === this.Characteristic.TargetHeaterCoolerState.AUTO) {
                    return "Auto";
                }
                return undefined;
            };
            // -------------------------
            // IR SEND
            // -------------------------
            let sendTimer;
            const sendIR = () => {
                if (sendTimer) {
                    clearTimeout(sendTimer);
                }
                sendTimer = setTimeout(async () => {
                    this.log.debug('SENDIR: called');
                    if (!this.client) {
                        this.log.error('SENDIR: mqtt client missing');
                        return;
                    }
                    this.log.debug(`SENDIR: mqtt connected=${this.client.connected}`);
                    if (!this.client.connected) {
                        this.log.error('MQTT not connected - skipping IR send');
                        return;
                    }
                    this.log.debug('SENDIR: before weather update');
                    await this.updateWeatherAndPush(service);
                    this.log.debug('SENDIR: after weather update');
                    if (state.mode ===
                        this.Characteristic.TargetHeaterCoolerState.HEAT) {
                        this.log.debug('HEAT mode ignored');
                        return;
                    }
                    const payload = {
                        Vendor: device.vendor || "LG",
                        Model: device.model || "1",
                        Power: state.power ? "On" : "Off",
                        Mode: getMode(),
                        Temp: state.mode === this.Characteristic.TargetHeaterCoolerState.AUTO
                            ? 24
                            : state.temp,
                        FanSpeed: getFan(),
                        SwingV: state.swing === this.Characteristic.SwingMode.SWING_ENABLED ? "On" : "Off",
                        Econo: state.econo ? "On" : "Off"
                    };
                    this.log.debug('================ IR SEND =================');
                    this.log.debug(`Device: ${device.name}`);
                    this.log.debug(`Topic : ${irTopic}`);
                    this.log.debug(`Payload: ${JSON.stringify(payload)}`);
                    this.log.debug('==========================================');
                    this.client.publish(irTopic, JSON.stringify(payload), {}, (err) => {
                        if (err) {
                            this.log.error(`MQTT publish error: ${err.message}`);
                        }
                        else {
                            this.log.info('MQTT publish success');
                        }
                    });
                    this.log.debug('SENDIR: publish() finished');
                }, 300);
            };
            // ACTIVE
            service.getCharacteristic(this.Characteristic.Active)
                .onGet(() => state.power
                ? this.Characteristic.Active.ACTIVE
                : this.Characteristic.Active.INACTIVE)
                .onSet((value) => {
                this.log.debug(`HK Active SET: ${value}`);
                state.power = value === this.Characteristic.Active.ACTIVE;
                syncMatter();
                sendIR();
            });
            // MODE
            service.getCharacteristic(this.Characteristic.TargetHeaterCoolerState)
                .onGet(() => state.mode)
                .onSet((value) => {
                this.log.debug(`HK Mode SET: ${value}`);
                state.mode = value;
                syncMatter();
                sendIR();
            });
            // CURRENT HVAC STATE
            service.getCharacteristic(this.Characteristic.CurrentHeaterCoolerState)
                .onGet(() => {
                if (!state.power) {
                    return this.Characteristic.CurrentHeaterCoolerState.INACTIVE;
                }
                if (state.mode ===
                    this.Characteristic.TargetHeaterCoolerState.COOL) {
                    return this.Characteristic.CurrentHeaterCoolerState.COOLING;
                }
                return this.Characteristic.CurrentHeaterCoolerState.IDLE;
            });
            // CURRENT TEMP
            service.getCharacteristic(this.Characteristic.CurrentTemperature)
                .onGet(() => {
                const mqttTemp = service.__currentTemp;
                if (typeof mqttTemp === 'number') {
                    return mqttTemp;
                }
                return this.weatherTemp;
            });
            // TARGET TEMP
            service.getCharacteristic(this.Characteristic.CoolingThresholdTemperature)
                .setProps({ minValue: 16, maxValue: 30, minStep: 1 })
                .onGet(() => {
                if (state.temp < 16)
                    return 16;
                if (state.temp > 30)
                    return 30;
                return state.temp;
            })
                .onSet((value) => {
                this.log.debug(`HK Temp SET: ${value}`);
                let temp = value;
                if (temp < 16)
                    temp = 16;
                if (temp > 30)
                    temp = 30;
                state.temp = temp;
                syncMatter();
                sendIR();
            });
            // HEATING TARGET TEMP
            service.getCharacteristic(this.Characteristic.HeatingThresholdTemperature)
                .setProps({ minValue: 16, maxValue: 30, minStep: 1 })
                .onGet(() => {
                if (state.temp < 16)
                    return 16;
                if (state.temp > 30)
                    return 30;
                return state.temp;
            })
                .onSet((value) => {
                this.log.debug(`HK Heat Temp SET: ${value}`);
                let temp = value;
                if (temp < 16)
                    temp = 16;
                if (temp > 30)
                    temp = 30;
                state.temp = temp;
                syncMatter();
                sendIR();
            });
            // FAN
            service.getCharacteristic(this.Characteristic.RotationSpeed)
                .onGet(() => state.fan)
                .onSet((value) => {
                this.log.debug(`HK Fan SET: ${value}`);
                state.fan = value;
                syncMatter();
                sendIR();
            });
            // SWING
            service.getCharacteristic(this.Characteristic.SwingMode)
                .onGet(() => state.swing)
                .onSet((value) => {
                this.log.debug(`HK Swing SET: ${value}`);
                state.swing = value;
                syncMatter();
                sendIR();
            });
            // ECONO
            service.getCharacteristic(this.Characteristic.LockPhysicalControls)
                .onGet(() => state.econo
                ? this.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED
                : this.Characteristic.LockPhysicalControls.CONTROL_LOCK_DISABLED)
                .onSet((value) => {
                this.log.debug(`HK Econo SET: ${value}`);
                state.econo =
                    value === this.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED;
                syncMatter();
                sendIR();
            });
            this.log.debug(`Device added: ${device.name}`);
            matterDevices.push({
                name: device.name,
                manufacturer: device.manufacturer || 'Tasmota',
                model: device.model || '1',
                serial: device.serial || '000',
                version: device.version || '1.0',
                state: {
                    power: state.power,
                    mode: state.mode === this.Characteristic.TargetHeaterCoolerState.AUTO ? 'auto' : 'cool',
                    temp: state.temp,
                    fan: state.fan,
                    swing: state.swing === this.Characteristic.SwingMode.SWING_ENABLED,
                    eco: state.econo,
                    currentTemp: service.__currentTemp ?? this.weatherTemp,
                },
                onControl: (change) => {
                    let changed = false;
                    if (typeof change.power === 'boolean' && state.power !== change.power) {
                        state.power = change.power;
                        service.updateCharacteristic(this.Characteristic.Active, change.power ? this.Characteristic.Active.ACTIVE : this.Characteristic.Active.INACTIVE);
                        changed = true;
                    }
                    if (change.mode) {
                        const nextMode = change.mode === 'auto'
                            ? this.Characteristic.TargetHeaterCoolerState.AUTO
                            : this.Characteristic.TargetHeaterCoolerState.COOL;
                        if (state.mode !== nextMode) {
                            state.mode = nextMode;
                            service.updateCharacteristic(this.Characteristic.TargetHeaterCoolerState, nextMode);
                            changed = true;
                        }
                    }
                    if (typeof change.temp === 'number' && state.temp !== change.temp) {
                        state.temp = change.temp;
                        service.updateCharacteristic(this.Characteristic.CoolingThresholdTemperature, change.temp);
                        service.updateCharacteristic(this.Characteristic.HeatingThresholdTemperature, change.temp);
                        changed = true;
                    }
                    if (typeof change.fan === 'number' && state.fan !== change.fan) {
                        state.fan = change.fan;
                        service.updateCharacteristic(this.Characteristic.RotationSpeed, change.fan);
                        changed = true;
                    }
                    if (typeof change.swing === 'boolean') {
                        const swing = change.swing
                            ? this.Characteristic.SwingMode.SWING_ENABLED
                            : this.Characteristic.SwingMode.SWING_DISABLED;
                        if (state.swing !== swing) {
                            state.swing = swing;
                            service.updateCharacteristic(this.Characteristic.SwingMode, swing);
                            changed = true;
                        }
                    }
                    if (typeof change.eco === 'boolean' && state.econo !== change.eco) {
                        state.econo = change.eco;
                        service.updateCharacteristic(this.Characteristic.LockPhysicalControls, change.eco
                            ? this.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED
                            : this.Characteristic.LockPhysicalControls.CONTROL_LOCK_DISABLED);
                        changed = true;
                    }
                    if (changed) {
                        syncMatter();
                        sendIR();
                    }
                },
            });
        }
        const matterOptions = (this.config.matter || {});
        if (matterOptions.enabled !== false) {
            this.matterBridge = new MatterBridge(this.log, this.api.user.storagePath(), matterOptions);
            await this.matterBridge.start(matterDevices);
            for (const matterDevice of matterDevices) {
                await this.matterBridge.sync(matterDevice.name, matterDevice.state);
            }
        }
    }
    async syncMatterForService(service) {
        const state = service.__state;
        if (!state) {
            return;
        }
        const accessory = this.accessories.find((candidate) => candidate.getService(this.Service.HeaterCooler) === service);
        if (!accessory) {
            return;
        }
        await this.matterBridge?.sync(accessory.displayName, {
            power: state.power,
            mode: state.mode === this.Characteristic.TargetHeaterCoolerState.AUTO ? 'auto' : 'cool',
            temp: state.temp,
            fan: state.fan,
            swing: state.swing === this.Characteristic.SwingMode.SWING_ENABLED,
            eco: state.econo,
            currentTemp: service.__currentTemp ?? this.weatherTemp,
        });
    }
}
//# sourceMappingURL=platform.js.map