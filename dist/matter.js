import { Environment, Endpoint, ServerNode, VendorId } from '@matter/main';
import { BridgedDeviceBasicInformationServer as BridgedInfo } from '@matter/main/behaviors/bridged-device-basic-information';
import { RoomAirConditionerDevice } from '@matter/main/devices/room-air-conditioner';
import { AggregatorEndpoint } from '@matter/main/endpoints/aggregator';
import { Thermostat } from '@matter/main/clusters/thermostat';
import { FanControl } from '@matter/main/clusters/fan-control';
import { ModeSelectServer } from '@matter/main/behaviors/mode-select';
import { join } from 'node:path';
export class MatterBridge {
    log;
    storagePath;
    options;
    server;
    endpoints = new Map();
    devices = new Map();
    constructor(log, storagePath, options = {}) {
        this.log = log;
        this.storagePath = storagePath;
        this.options = options;
    }
    async start(devices) {
        if (this.options.enabled === false || devices.length === 0) {
            return;
        }
        // Matter.js persists fabrics and commissioning keys under Homebridge's storage folder.
        Environment.default.vars.set('storage.path', join(this.storagePath, 'universal-tasmota-irhvac-matter'));
        const server = await ServerNode.create({
            id: 'universal-tasmota-irhvac',
            network: { port: this.options.port ?? 5540 },
            commissioning: {
                passcode: this.options.passcode ?? 20202021,
                discriminator: this.options.discriminator ?? 3840,
            },
            productDescription: {
                name: 'Universal Tasmota IR HVAC',
                deviceType: AggregatorEndpoint.deviceType,
            },
            basicInformation: {
                vendorName: 'Universal Tasmota IR HVAC',
                vendorId: VendorId(0xfff1),
                productName: 'Universal Tasmota IR HVAC',
                productLabel: 'Universal Tasmota IR HVAC',
                productId: 0x8000,
                serialNumber: 'tasmota-irhvac-bridge',
                uniqueId: 'universal-tasmota-irhvac',
            },
        });
        const aggregator = new Endpoint(AggregatorEndpoint, { id: 'hvac-aggregator' });
        await server.add(aggregator);
        for (const [index, device] of devices.entries()) {
            const endpointId = device.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32)
                || `device-${index + 1}`;
            const endpointType = RoomAirConditionerDevice.with(BridgedInfo, RoomAirConditionerDevice.requirements.server.mandatory.Thermostat.with('Cooling', 'AutoMode'), RoomAirConditionerDevice.requirements.server.optional.FanControl.with('MultiSpeed', 'Auto', 'Rocking'), ModeSelectServer);
            const endpointState = {
                id: `hvac-${endpointId}`,
                bridgedDeviceBasicInformation: {
                    nodeLabel: device.name,
                    vendorName: device.manufacturer,
                    productName: device.model,
                    productLabel: device.name,
                    serialNumber: device.serial,
                    reachable: true,
                },
                onOff: { onOff: device.state.power },
                thermostat: {
                    externalMeasuredIndoorTemperature: Math.round((device.state.currentTemp ?? 24) * 100),
                    absMinHeatSetpointLimit: 700,
                    absMaxHeatSetpointLimit: 3000,
                    minHeatSetpointLimit: 1400,
                    maxHeatSetpointLimit: 2800,
                    absMinCoolSetpointLimit: 1600,
                    absMaxCoolSetpointLimit: 3000,
                    minCoolSetpointLimit: 1600,
                    maxCoolSetpointLimit: 3000,
                    minSetpointDeadBand: 20,
                    occupiedCoolingSetpoint: Math.round(device.state.temp * 100),
                    controlSequenceOfOperation: 0,
                    systemMode: this.getSystemMode(device.state),
                },
                fanControl: {
                    fanModeSequence: FanControl.FanModeSequence.OffLowMedHighAuto,
                    fanMode: this.getFanMode(device.state.fan),
                    percentSetting: this.getFanPercent(device.state.fan),
                    percentCurrent: this.getFanPercent(device.state.fan) ?? 67,
                    speedMax: 3,
                    speedSetting: this.getFanSpeed(device.state.fan),
                    speedCurrent: device.state.fan >= 100 ? 2 : this.getFanSpeed(device.state.fan) ?? 2,
                    rockSupport: { rockUpDown: true },
                    rockSetting: { rockUpDown: device.state.swing },
                },
                modeSelect: {
                    description: 'Energy saving mode',
                    standardNamespace: null,
                    supportedModes: [
                        { label: 'Standard', mode: 0, semanticTags: [] },
                        { label: 'Eco', mode: 1, semanticTags: [] },
                    ],
                    currentMode: device.state.eco ? 1 : 0,
                    startUpMode: null,
                },
            };
            const endpoint = new Endpoint(endpointType, endpointState);
            await aggregator.add(endpoint);
            this.endpoints.set(device.name, endpoint);
            this.devices.set(device.name, device);
            endpoint.events.onOff.onOff$Changed.on((onOff) => {
                const changed = device.state.power !== onOff;
                device.state.power = onOff;
                if (changed) {
                    device.onControl({ power: onOff });
                }
            });
            endpoint.events.thermostat.systemMode$Changed.on((systemMode) => {
                const power = systemMode !== Thermostat.SystemMode.Off;
                const mode = systemMode === Thermostat.SystemMode.Auto ? 'auto' : 'cool';
                const changes = {};
                if (device.state.power !== power) {
                    changes.power = power;
                }
                if (power && device.state.mode !== mode) {
                    changes.mode = mode;
                }
                device.state.power = power;
                if (power) {
                    device.state.mode = mode;
                }
                if (Object.keys(changes).length > 0) {
                    device.onControl(changes);
                }
            });
            endpoint.events.thermostat.occupiedCoolingSetpoint$Changed.on((setpoint) => {
                const temp = Math.max(16, Math.min(30, setpoint / 100));
                const changed = device.state.temp !== temp;
                device.state.temp = temp;
                if (changed) {
                    device.onControl({ temp });
                }
            });
            endpoint.events.fanControl.fanMode$Changed.on((fanMode) => {
                if (fanMode === FanControl.FanMode.Off) {
                    void this.sync(device.name, device.state);
                    return;
                }
                const fan = this.getFanValue(fanMode);
                if (fan !== undefined && device.state.fan !== fan) {
                    device.state.fan = fan;
                    device.onControl({ fan });
                }
            });
            endpoint.events.fanControl.percentSetting$Changed.on((percent) => {
                if (percent === null || percent <= 0) {
                    return;
                }
                const fan = this.roundFanPercent(percent);
                if (device.state.fan !== fan) {
                    device.state.fan = fan;
                    device.onControl({ fan });
                }
            });
            endpoint.events.fanControl.speedSetting$Changed.on((speed) => {
                if (speed === null || speed <= 0) {
                    return;
                }
                const fan = this.getFanValueFromSpeed(speed);
                if (device.state.fan !== fan) {
                    device.state.fan = fan;
                    device.onControl({ fan });
                }
            });
            endpoint.events.fanControl.rockSetting$Changed.on((rock) => {
                const swing = rock.rockUpDown === true;
                if (device.state.swing !== swing) {
                    device.state.swing = swing;
                    device.onControl({ swing });
                }
            });
            endpoint.events.modeSelect.currentMode$Changed.on((currentMode) => {
                const eco = currentMode === 1;
                if (device.state.eco !== eco) {
                    device.state.eco = eco;
                    device.onControl({ eco });
                }
            });
            endpoint.events.identify.startIdentifying.on(() => {
                this.log.info(`Matter identify requested for ${device.name}`);
            });
        }
        this.server = server;
        await server.start();
        this.log.info(`Matter bridge started with ${devices.length} HVAC device(s)`);
    }
    async sync(name, state) {
        const endpoint = this.endpoints.get(name);
        if (!endpoint) {
            return;
        }
        try {
            const device = this.devices.get(name);
            if (device) {
                device.state = { ...state };
            }
            await endpoint.set({
                onOff: { onOff: state.power },
                thermostat: {
                    systemMode: this.getSystemMode(state),
                    occupiedCoolingSetpoint: Math.round(state.temp * 100),
                    externalMeasuredIndoorTemperature: Math.round((state.currentTemp ?? 24) * 100),
                },
                fanControl: {
                    fanMode: this.getFanMode(state.fan),
                    percentSetting: this.getFanPercent(state.fan),
                    percentCurrent: this.getFanPercent(state.fan) ?? 67,
                    speedSetting: this.getFanSpeed(state.fan),
                    speedCurrent: state.fan >= 100 ? 2 : this.getFanSpeed(state.fan) ?? 2,
                    rockSetting: { rockUpDown: state.swing },
                },
                modeSelect: { currentMode: state.eco ? 1 : 0 },
            });
        }
        catch (error) {
            this.log.error(`Matter state update failed for ${name}: ${String(error)}`);
        }
    }
    async stop() {
        await this.server?.stop();
    }
    getSystemMode(state) {
        if (!state.power) {
            return Thermostat.SystemMode.Off;
        }
        return state.mode === 'auto' ? Thermostat.SystemMode.Auto : Thermostat.SystemMode.Cool;
    }
    getFanMode(fan) {
        if (fan >= 100)
            return FanControl.FanMode.Auto;
        if (fan <= 20)
            return FanControl.FanMode.Low;
        if (fan <= 60)
            return FanControl.FanMode.Medium;
        return FanControl.FanMode.High;
    }
    getFanPercent(fan) {
        if (fan >= 100)
            return null;
        if (fan <= 20)
            return 33;
        if (fan <= 60)
            return 67;
        return 100;
    }
    getFanSpeed(fan) {
        if (fan >= 100)
            return null;
        if (fan <= 20)
            return 1;
        if (fan <= 60)
            return 2;
        return 3;
    }
    getFanValue(mode) {
        switch (mode) {
            case FanControl.FanMode.Auto: return 100;
            case FanControl.FanMode.Low: return 20;
            case FanControl.FanMode.Medium: return 50;
            case FanControl.FanMode.High: return 80;
            default: return undefined;
        }
    }
    getFanValueFromSpeed(speed) {
        return speed <= 1 ? 20 : speed === 2 ? 50 : 80;
    }
    roundFanPercent(percent) {
        return percent <= 33 ? 20 : percent <= 66 ? 50 : 80;
    }
}
//# sourceMappingURL=matter.js.map