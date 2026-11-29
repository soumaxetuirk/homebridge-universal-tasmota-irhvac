export type MatterHvacState = {
    power: boolean;
    mode: 'cool' | 'auto';
    temp: number;
    fan: number;
    swing: boolean;
    eco: boolean;
    currentTemp?: number;
};
type MatterControl = Partial<Pick<MatterHvacState, 'power' | 'temp' | 'fan' | 'swing' | 'eco'>> & {
    mode?: 'cool' | 'auto';
};
export type MatterHvacDevice = {
    name: string;
    manufacturer: string;
    model: string;
    serial: string;
    version: string;
    state: MatterHvacState;
    onControl: (change: MatterControl) => void;
};
export type MatterOptions = {
    enabled?: boolean;
    port?: number;
    passcode?: number;
    discriminator?: number;
};
export declare class MatterBridge {
    private readonly log;
    private readonly storagePath;
    private readonly options;
    private server?;
    private readonly endpoints;
    private readonly devices;
    constructor(log: {
        info: (message: string) => void;
        error: (message: string) => void;
    }, storagePath: string, options?: MatterOptions);
    start(devices: MatterHvacDevice[]): Promise<void>;
    sync(name: string, state: MatterHvacState): Promise<void>;
    stop(): Promise<void>;
    private getSystemMode;
    private getFanMode;
    private getFanPercent;
    private getFanSpeed;
    private getFanValue;
    private getFanValueFromSpeed;
    private roundFanPercent;
}
export {};
