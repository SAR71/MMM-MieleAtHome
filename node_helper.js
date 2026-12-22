const NodeHelper = require("node_helper");
const Log = require("logger");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const https = require("node:https");

const AUTHORIZATION_URL = "https://auth.domestic.miele-iot.com/partner/realms/mcs/protocol/openid-connect/auth";
const TOKEN_URL = "https://auth.domestic.miele-iot.com/partner/realms/mcs/protocol/openid-connect/token";
const LEGACY_TOKEN_URL = "https://api.mcs3.miele.com/thirdparty/token/";
const DEVICES_URL = "https://api.mcs3.miele.com/v1/devices";
const CAPABILITY_TYPES = {
    status: new Set([1, 2, 7, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 23, 24, 25, 27, 31, 32, 33, 34, 45, 67, 68, 74]),
    programPhase: new Set([1, 2, 7, 12, 13, 14, 15, 16, 17, 18, 19, 20]),
    remainingTime: new Set([1, 2, 7, 12, 13, 14, 15, 16, 17, 18, 19]),
    elapsedTime: new Set([1, 2, 7, 12, 13, 14, 15, 16, 17, 18, 19]),
    targetTemperature: new Set([1, 2, 7, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 23]),
    signalInfo: new Set([1, 2, 7, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 23, 24, 25, 27, 31, 32, 33, 34, 45]),
    signalFailure: new Set([1, 2, 7, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 23, 24, 25, 27, 31, 32, 33, 34, 45, 67, 68, 74]),
    signalDoor: new Set([1, 2, 7, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21])
};
const DOOR_BADGE_DISABLED_TYPES = new Set([18, 27]);

// Values of state.status.value_raw. They do not depend on the API language.
const STATUS_OFF = new Set([1, 10, 255]); // off, idle, not connected
const STATUS_RUNNING = new Set([5, 13, 14, 15, 146, 147]); // in use, super cooling/freezing/heating, auto cleaning
const STATUS_ACTIVE = new Set([4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 146, 147]); // everything from "waiting to start" on, except idle
const STATUS_PAUSED = 6;
const STATUS_FAILURE = 8;

const SECRET_CONFIG_KEYS = ["userName", "password", "client_ID", "client_Secret", "authorizationCode"];
const REQUEST_TIMEOUT_MS = 30 * 1000;
const AUTH_RETRY_MIN_MS = 30 * 1000;
const AUTH_RETRY_MAX_MS = 10 * 60 * 1000;
const FORCED_RENEWAL_COOLDOWN_MS = 5 * 60 * 1000;

module.exports = NodeHelper.create({
    requiresVersion: "2.1.0",

    debugLog: function (message) {
        if (this.config && this.config.debug) {
            Log.log(message);
        }
    },

    start: function () {
        this.tokenFile = path.join(__dirname, "mieletoken.json");
        this.tokenData = null;
        this.pollTimer = null;
        this.authRetryTimer = null;
        this.authRetryDelay = AUTH_RETRY_MIN_MS;
        this.renewalPromise = null;
        this.lastForcedRenewal = 0;
        this.availableTypeIcons = this.loadAvailableTypeIcons();
    },

    stop: function () {
        this.stopDevicePolling();
        this.clearAuthRetry();
    },

    socketNotificationReceived: function (notification, payload) {
        this.debugLog(this.name + " received a socket notification: " + notification);
        switch (notification) {
            case "SET_CONFIG":
                this.config = payload;
                this.debugLog(this.name + " config set to: " + JSON.stringify(this.redactConfig(this.config)));
                this.initializeAuth();
                break;
            case "EXCHANGE_AUTH_CODE":
                if (payload && payload.authorizationCode) {
                    this.config.authorizationCode = payload.authorizationCode;
                    this.initializeAuth();
                }
                break;
        }
    },

    redactConfig: function (config) {
        const redacted = { ...config };
        for (const key of SECRET_CONFIG_KEYS) {
            if (redacted[key]) {
                redacted[key] = "***";
            }
        }
        return redacted;
    },

    initializeAuth: async function () {
        this.clearAuthRetry();

        try {
            this.validateConfig();
            this.tokenFile = await this.selectTokenFilePath();
            Log.log(this.name + " using token file: " + this.tokenFile);

            const tokenFromFile = await this.readTokenFile();
            if (this.isTokenValid(tokenFromFile)) {
                this.tokenData = tokenFromFile;
            } else {
                await this.renewToken(tokenFromFile && tokenFromFile.refresh_token);
            }

            this.authRetryDelay = AUTH_RETRY_MIN_MS;
            this.handleTokenReady();
        } catch (error) {
            this.handleAuthFailure(error);
            if (error.isTemporary) {
                this.scheduleAuthRetry();
            }
        }
    },

    handleAuthFailure: function (error) {
        if (error.authorizationUrl) {
            Log.log(this.name + " authorization required. Login URL: " + error.authorizationUrl);
            this.sendSocketNotification("MIELE_AUTH_REQUIRED", {
                authorizationUrl: error.authorizationUrl,
                message: error.message
            });
            return;
        }

        Log.error(this.name + " authentication failed: " + error.message);
        this.sendSocketNotification("MIELE_AUTH_ERROR", {
            message: error.message
        });
    },

    scheduleAuthRetry: function () {
        this.clearAuthRetry();
        this.debugLog(this.name + " retrying authentication in " + (this.authRetryDelay / 1000) + " s");
        this.authRetryTimer = setTimeout(() => this.initializeAuth(), this.authRetryDelay);
        this.authRetryDelay = Math.min(this.authRetryDelay * 2, AUTH_RETRY_MAX_MS);
    },

    clearAuthRetry: function () {
        if (this.authRetryTimer) {
            clearTimeout(this.authRetryTimer);
            this.authRetryTimer = null;
        }
    },

    validateConfig: function () {
        if (!this.config || !this.config.client_ID || !this.config.client_Secret) {
            throw new Error("Missing client_ID/client_Secret in module config");
        }

        const mode = this.getAuthMode();
        if (mode !== "authorization_code" && mode !== "legacy" && mode !== "password") {
            throw new Error("Invalid authMode. Use 'authorization_code' or 'legacy'.");
        }

        if ((mode === "legacy" || mode === "password") && (!this.config.userName || !this.config.password)) {
            throw new Error("Legacy auth requires userName and password in module config.");
        }
    },

    getAuthMode: function () {
        return String(this.config && this.config.authMode ? this.config.authMode : "authorization_code").toLowerCase();
    },

    isLegacyAuthMode: function () {
        const mode = this.getAuthMode();
        return mode === "legacy" || mode === "password";
    },

    getTokenFileCandidates: function () {
        const candidates = [];
        const configuredPath = this.config && this.config.tokenFile ? String(this.config.tokenFile).trim() : "";

        if (configuredPath) {
            candidates.push(path.isAbsolute(configuredPath) ? configuredPath : path.resolve(__dirname, configuredPath));
        }

        candidates.push(path.join(__dirname, "mieletoken.json"));
        candidates.push(path.join(os.homedir(), "MagicMirror", "config", "MMM-MieleAtHome-token.json"));
        candidates.push(path.join(os.tmpdir(), "MMM-MieleAtHome-token.json"));

        return [...new Set(candidates)];
    },

    selectTokenFilePath: async function (candidateList) {
        const candidates = Array.isArray(candidateList) && candidateList.length > 0
            ? candidateList
            : this.getTokenFileCandidates();

        for (const filePath of candidates) {
            const dirPath = path.dirname(filePath);

            try {
                await fs.promises.mkdir(dirPath, { recursive: true });
            } catch {
                continue;
            }

            if (fs.existsSync(filePath)) {
                try {
                    await fs.promises.access(filePath, fs.constants.R_OK | fs.constants.W_OK);
                    return filePath;
                } catch {
                    continue;
                }
            }

            try {
                await fs.promises.access(dirPath, fs.constants.W_OK);
                return filePath;
            } catch {
                continue;
            }
        }

        throw new Error("No writable token file location found. Set config.tokenFile to a writable path.");
    },

    writeTokenFile: async function (targetPath, data) {
        await fs.promises.writeFile(targetPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    },

    // Concurrent callers share one renewal, because a refresh token may only be usable once.
    renewToken: function (refreshToken) {
        if (!this.renewalPromise) {
            this.renewalPromise = this.requestNewToken(refreshToken).finally(() => {
                this.renewalPromise = null;
            });
        }
        return this.renewalPromise;
    },

    // Tries the refresh token first and falls back to a new login if Miele rejects it.
    requestNewToken: async function (refreshToken) {
        const legacy = this.isLegacyAuthMode();

        if (refreshToken) {
            try {
                const refreshed = legacy
                    ? await this.refreshLegacyAccessToken(refreshToken)
                    : await this.refreshAccessToken(refreshToken);
                // Keep the current refresh token if the response does not contain a new one.
                this.tokenData = await this.saveToken({ refresh_token: refreshToken, ...refreshed }, legacy ? "legacy_refresh_token" : "refresh_token");
                return;
            } catch (error) {
                if (!error.isRejected) {
                    throw error;
                }
                Log.log(this.name + " refresh token was rejected, logging in again: " + error.message);
            }
        }

        if (legacy) {
            const token = await this.requestLegacyPasswordToken();
            this.tokenData = await this.saveToken(token, "legacy_password");
            return;
        }

        if (this.config.authorizationCode) {
            try {
                const exchanged = await this.exchangeAuthorizationCode(this.config.authorizationCode);
                this.tokenData = await this.saveToken(exchanged, "authorization_code");
                return;
            } catch (error) {
                if (!error.isRejected) {
                    throw error;
                }
                // An authorization code works only once, so an old one in the config is expected to fail.
                Log.log(this.name + " authorization code was rejected: " + error.message);
            }
        }

        const loginRequired = new Error("Open login URL, authorize, and set authorizationCode in config.");
        loginRequired.isRejected = true;
        loginRequired.authorizationUrl = this.buildAuthorizationUrl();
        throw loginRequired;
    },

    handleTokenReady: function () {
        this.sendSocketNotification("MIELE_TOKEN_READY", {
            expires_at: this.tokenData.expires_at
        });
        this.startDevicePolling();
    },

    startDevicePolling: function () {
        this.stopDevicePolling();

        const intervalMs = Math.max(5000, Number(this.config && this.config.updateFrequency) || 60000);

        this.updateDevices().catch((error) => {
            this.debugLog(this.name + " initial device update failed: " + error.message);
        });

        this.pollTimer = setInterval(() => {
            this.updateDevices().catch((error) => {
                this.debugLog(this.name + " periodic device update failed: " + error.message);
            });
        }, intervalMs);
    },

    stopDevicePolling: function () {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    },

    updateDevices: async function () {
        try {
            await this.ensureValidAccessToken();
            const response = await this.getDevices();

            if (this.config && this.config.debug) {
                this.debugLog(this.name + " raw API payload: " + this.safeStringify(response));
            }

            const devices = this.normalizeDevices(response);
            this.sendSocketNotification("MIELE_DEVICES_UPDATE", {
                devices: devices,
                updatedAt: Date.now()
            });
        } catch (error) {
            if (error.isRejected) {
                // Repeating a rejected login on every poll could lock the account.
                this.stopDevicePolling();
                this.handleAuthFailure(error);
                return;
            }

            Log.error(this.name + " device update failed: " + error.message);
            this.sendSocketNotification("MIELE_DEVICES_ERROR", {
                message: error.message
            });
            throw error;
        }
    },

    ensureValidAccessToken: async function () {
        if (!this.isTokenValid(this.tokenData)) {
            await this.renewToken(this.tokenData && this.tokenData.refresh_token);
        }
    },

    getDevices: async function () {
        const language = this.config && this.config.language ? this.config.language : "de";
        const url = new URL(DEVICES_URL);
        url.searchParams.set("language", language);

        const usedToken = this.tokenData.access_token;

        try {
            return await this.getJson(url.toString(), usedToken);
        } catch (error) {
            if (error.statusCode !== 401) {
                throw error;
            }

            // Miele rejected the token before it expired. Another request may have renewed it already.
            if (this.tokenData.access_token === usedToken) {
                if (Date.now() - this.lastForcedRenewal < FORCED_RENEWAL_COOLDOWN_MS) {
                    throw error;
                }
                this.lastForcedRenewal = Date.now();
                await this.renewToken(this.tokenData.refresh_token);
            }

            return this.getJson(url.toString(), this.tokenData.access_token);
        }
    },

    getJson: function (url, accessToken) {
        return new Promise((resolve, reject) => {
            const urlObj = new URL(url);

            const req = https.request({
                protocol: urlObj.protocol,
                hostname: urlObj.hostname,
                port: urlObj.port || 443,
                path: urlObj.pathname + urlObj.search,
                method: "GET",
                headers: {
                    "Authorization": "Bearer " + accessToken,
                    "Accept": "application/json"
                }
            }, (res) => {
                let responseData = "";

                res.on("data", (chunk) => {
                    responseData += chunk;
                });

                res.on("end", () => {
                    let parsed;

                    try {
                        parsed = responseData ? JSON.parse(responseData) : {};
                    } catch {
                        reject(new Error("Miele API returned invalid JSON"));
                        return;
                    }

                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        resolve(parsed);
                        return;
                    }

                    const err = new Error("Miele API request failed: HTTP " + res.statusCode);
                    err.statusCode = res.statusCode;
                    err.payload = parsed;
                    reject(err);
                });
            });

            req.on("error", (error) => reject(error));
            req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error("Miele did not answer in time")));
            req.end();
        });
    },

    safeStringify: function (value) {
        try {
            return JSON.stringify(value, null, 2);
        } catch (error) {
            return "[unserializable payload: " + error.message + "]";
        }
    },

    normalizeDevices: function (apiData) {
        const devicesObj = apiData && typeof apiData === "object" ? apiData : {};

        return Object.keys(devicesObj).map((deviceId) => {
            const device = devicesObj[deviceId] || {};
            const ident = device.ident || {};
            const state = device.state || {};
            const typeRaw = this.readValueRaw(ident.type);
            const supportsStatus = this.supportsCapability(typeRaw, "status", state, "status");
            const supportsProgramPhase = this.supportsCapability(typeRaw, "programPhase", state, "programPhase");
            const supportsRemainingTime = this.supportsCapability(typeRaw, "remainingTime", state, "remainingTime");
            const supportsElapsedTime = this.supportsCapability(typeRaw, "elapsedTime", state, "elapsedTime");
            const supportsTargetTemperature = this.supportsCapability(typeRaw, "targetTemperature", state, "targetTemperature");
            let supportsSignalDoor = this.supportsCapability(typeRaw, "signalDoor", state, "signalDoor") || state.doorState !== undefined;
            const supportsSignalInfo = this.supportsCapability(typeRaw, "signalInfo", state, "signalInfo");
            const supportsSignalFailure = this.supportsCapability(typeRaw, "signalFailure", state, "signalFailure");

            if (this.shouldHideDoorIndicator(typeRaw)) {
                supportsSignalDoor = false;
            }

            const statusRaw = this.extractRawNumber(state.status);
            const statusText = supportsStatus ? this.sanitizeDisplayText(this.localizedValue(state.status && state.status.value_localized), "") : "";
            const programText = supportsProgramPhase ? this.sanitizeDisplayText(this.localizedValue(state.programPhase && state.programPhase.value_localized), "") : "";
            const targetTemp = supportsTargetTemperature ? this.sanitizeDisplayText(this.extractTemperature(state.targetTemperature), "") : "";
            const remainingTime = supportsRemainingTime ? this.sanitizeDisplayText(this.formatRemainingTime(state.remainingTime), "") : "";
            const elapsedMinutes = supportsElapsedTime ? this.durationArrayToMinutes(state.elapsedTime) : null;
            const remainingMinutes = supportsRemainingTime ? this.durationArrayToMinutes(state.remainingTime) : null;
            const progressPercent = this.calculateProgressPercent(elapsedMinutes, remainingMinutes);
            const doorState = state.doorState !== undefined ? state.doorState : state.signalDoor;
            const doorLabel = supportsSignalDoor ? this.sanitizeDisplayText(this.localizedValue(doorState && doorState.value_localized), "") : "";
            const doorOpen = supportsSignalDoor ? this.extractDoorOpen(doorState, doorLabel) : null;
            const hasFailure = supportsSignalFailure ? this.readStateFlag(state, ["signalFailure", "error", "failure"]) : false;
            const hasInfo = supportsSignalInfo ? this.readStateFlag(state, ["signalInfo", "info"]) : false;
            const isOn = this.isDeviceOn(statusRaw, statusText, typeRaw);
            const statusClass = this.resolveStatusClass(statusRaw, statusText, hasFailure, isOn);
            const isActive = this.isDeviceActive(statusText || "", programText || "", remainingMinutes, statusRaw);
            const isProgramFinished = this.isProgramFinished(programText || "");
            const safeType = this.sanitizeDisplayText(ident.type && ident.type.value_localized ? this.localizedValue(ident.type.value_localized) : "", "");
            const safeName = this.sanitizeDisplayText(ident.deviceName, "") || safeType || deviceId;

            if (this.config && this.config.debug && Number(typeRaw) === 27) {
                this.debugLog(this.name + " cooktop state keys (" + safeName + "): " + Object.keys(state).join(", "));
                this.debugLog(this.name + " cooktop plateStep (" + safeName + "): " + this.safeStringify(state.plateStep));
                this.debugLog(this.name + " cooktop timers (" + safeName + "): " + this.safeStringify(state.timers || state.timer || state.zoneTimers || state.cookingZoneTimers));
            }

            const detailBadges = this.buildDetailBadges({
                typeRaw: typeRaw,
                state: state,
                remainingTime: remainingTime,
                targetTemperature: targetTemp,
                isCoolingDevice: this.isCoolingDeviceType(typeRaw)
            });

            return {
                id: deviceId,
                name: safeName,
                type: safeType,
                typeRaw: typeRaw,
                iconPath: this.resolveDeviceIconPath(typeRaw),
                status: statusText || "Unbekannt",
                statusRaw: statusRaw,
                programPhase: programText || "",
                targetTemperature: targetTemp,
                remainingTime: remainingTime,
                progressPercent: progressPercent,
                elapsedMinutes: elapsedMinutes,
                remainingMinutes: remainingMinutes,
                doorOpen: doorOpen,
                doorLabel: doorLabel || (doorOpen === true ? "Offen" : (doorOpen === false ? "Geschlossen" : "")),
                hasFailure: hasFailure,
                hasInfo: hasInfo,
                isOn: isOn,
                isActive: isActive,
                isProgramFinished: isProgramFinished,
                detailBadges: detailBadges,
                supports: {
                    status: supportsStatus,
                    programPhase: supportsProgramPhase,
                    remainingTime: supportsRemainingTime,
                    elapsedTime: supportsElapsedTime,
                    targetTemperature: supportsTargetTemperature,
                    signalDoor: supportsSignalDoor,
                    signalInfo: supportsSignalInfo,
                    signalFailure: supportsSignalFailure
                },
                statusClass: statusClass
            };
        });
    },

    readValueRaw: function (mieleValue) {
        if (mieleValue && typeof mieleValue === "object" && mieleValue.value_raw !== undefined) {
            return mieleValue.value_raw;
        }
        return null;
    },

    extractRawNumber: function (mieleValue) {
        const raw = this.readValueRaw(mieleValue);
        if (raw === null || raw === "") {
            return null; // Number(null) would be 0
        }

        const parsed = Number(raw);

        if (Number.isNaN(parsed)) {
            return null;
        }

        return parsed;
    },

    sanitizeDisplayText: function (value, fallbackValue) {
        const fallback = fallbackValue !== undefined ? fallbackValue : "";

        if (value === undefined || value === null) {
            return fallback;
        }

        const text = String(value).trim();
        const normalized = text.toLowerCase();

        if (!text || normalized === "undefined" || normalized === "null" || normalized === "nan") {
            return fallback;
        }

        return text;
    },

    isCoolingDeviceType: function (typeRaw) {
        const coolingTypes = new Set([20, 21, 23, 68]);
        const typeNumber = Number(typeRaw);

        if (Number.isNaN(typeNumber)) {
            return false;
        }

        return coolingTypes.has(typeNumber);
    },

    shouldHideDoorIndicator: function (typeRaw) {
        const typeNumber = Number(typeRaw);

        if (Number.isNaN(typeNumber)) {
            return false;
        }

        return DOOR_BADGE_DISABLED_TYPES.has(typeNumber);
    },

    isCooktopType: function (typeRaw) {
        return Number(typeRaw) === 27;
    },

    isOvenLikeType: function (typeRaw) {
        const ovenLikeTypes = new Set([1, 2, 7, 12, 13, 14, 15, 16, 17, 19, 31, 32, 33, 34]);
        const typeNumber = Number(typeRaw);

        if (Number.isNaN(typeNumber)) {
            return false;
        }

        return ovenLikeTypes.has(typeNumber);
    },

    buildDetailBadges: function (params) {
        const state = params && params.state ? params.state : {};
        const remainingTime = this.sanitizeDisplayText(params && params.remainingTime ? params.remainingTime : "", "");
        const isCoolingDevice = !!(params && params.isCoolingDevice);
        const showIstSollLabels = this.isOvenLikeType(params && params.typeRaw);
        const badges = [];

        if (remainingTime) {
            badges.push("Rest " + remainingTime);
        }

        if (this.isCooktopType(params && params.typeRaw)) {
            const cooktopBadges = this.extractCooktopDetailBadges(state);
            for (const badge of cooktopBadges) {
                badges.push(badge);
            }
        }

        const temperatureEntries = this.extractTemperatureEntries(state, isCoolingDevice, showIstSollLabels);
        for (const entry of temperatureEntries) {
            badges.push(entry);
        }

        const uniqueBadges = [...new Set(badges.filter((item) => !!this.sanitizeDisplayText(item, "")))];
        return uniqueBadges.slice(0, 4);
    },

    extractCooktopDetailBadges: function (state) {
        const badges = [];
        const zoneBadges = this.extractCooktopZoneBadges(state);
        const timerBadges = this.extractCooktopTimerBadges(state);

        for (const badge of zoneBadges) {
            badges.push(badge);
        }

        for (const badge of timerBadges) {
            badges.push(badge);
        }

        return badges;
    },

    extractCooktopZoneBadges: function (state) {
        const containers = [state.cookingZones, state.hobZones, state.zones, state.zoneStates, state.plateStep];
        const badges = [];

        for (const container of containers) {
            if (!container || typeof container !== "object") {
                continue;
            }

            const entries = Array.isArray(container)
                ? container.map((item, index) => [String(index + 1), item])
                : Object.entries(container);

            for (const [zoneKey, zoneValue] of entries) {
                if (zoneValue === undefined || zoneValue === null) {
                    continue;
                }

                const zoneObject = typeof zoneValue === "object"
                    ? zoneValue
                    : { powerLevel: zoneValue };

                const zoneLabel = this.resolveCooktopZoneLabel(zoneKey, zoneObject.zone);
                const levelValue = this.extractNumericLike(zoneObject.powerLevel ?? zoneObject.level ?? zoneObject.stage ?? zoneObject.intensity ?? zoneObject.value ?? zoneObject.value_raw);
                const tempValue = this.normalizeTemperatureValue(zoneObject.temperature ?? zoneObject.targetTemperature ?? zoneObject.temp);
                const tempUnit = this.normalizeTemperatureUnit(zoneObject.unit);
                const zoneActive = this.valueToBoolean(zoneObject.active ?? zoneObject.on ?? zoneObject.isOn ?? levelValue);
                const details = [];

                if (typeof levelValue === "number" && levelValue > 0) {
                    details.push("Stufe " + String(levelValue));
                }

                if (tempValue && tempValue.text) {
                    const unit = tempUnit || (tempValue.numericLike ? "°C" : "");
                    details.push(unit ? tempValue.text + " " + unit : tempValue.text);
                }

                if (details.length === 0 && zoneActive) {
                    details.push("an");
                }

                if (details.length === 0) {
                    continue;
                }

                badges.push(zoneLabel + " " + details.join(" · "));
            }
        }

        return badges.slice(0, 3);
    },

    extractCooktopTimerBadges: function (state) {
        const containers = [state.timers, state.timer, state.zoneTimers, state.cookingZoneTimers, state.plateTimer];
        const badges = [];

        for (const container of containers) {
            if (!container || typeof container !== "object") {
                continue;
            }

            const entries = Array.isArray(container)
                ? container.map((item, index) => [String(index + 1), item])
                : Object.entries(container);

            for (const [timerKey, timerValue] of entries) {
                const durationText = this.extractTimerDuration(timerValue);
                if (!durationText || durationText === "00:00") {
                    continue;
                }

                const zoneLabel = this.resolveCooktopZoneLabel(timerKey, timerValue && timerValue.zone);
                badges.push(zoneLabel + " Timer " + durationText);
            }
        }

        return badges.slice(0, 2);
    },

    extractTimerDuration: function (value) {
        if (Array.isArray(value) && value.length >= 2) {
            return this.formatRemainingTime(value);
        }

        if (typeof value === "number") {
            if (value <= 0) {
                return "";
            }
            const minutes = Math.floor(value);
            const hoursPart = Math.floor(minutes / 60);
            const minutesPart = minutes % 60;
            return String(hoursPart).padStart(2, "0") + ":" + String(minutesPart).padStart(2, "0");
        }

        if (!value || typeof value !== "object") {
            return "";
        }

        const candidates = [value.remainingTime, value.time, value.timeLeft, value.duration, value.value, value.value_raw];
        for (const candidate of candidates) {
            const parsed = this.extractTimerDuration(candidate);
            if (parsed) {
                return parsed;
            }
        }

        return "";
    },

    resolveCooktopZoneLabel: function (key, zoneRaw) {
        const zoneNumber = this.extractNumericLike(zoneRaw);
        if (typeof zoneNumber === "number" && zoneNumber > 0) {
            return "Zone " + String(zoneNumber);
        }

        const normalizedKey = String(key || "").toLowerCase();
        const keyNumberMatch = normalizedKey.match(/\d+/);
        if (keyNumberMatch) {
            return "Zone " + keyNumberMatch[0];
        }

        return "Zone";
    },

    extractNumericLike: function (value) {
        if (typeof value === "number" && Number.isFinite(value)) {
            return value;
        }

        if (typeof value === "string") {
            const parsed = Number(value.replace(",", "."));
            return Number.isFinite(parsed) ? parsed : null;
        }

        if (!value || typeof value !== "object") {
            return null;
        }

        if (value.value !== undefined) {
            return this.extractNumericLike(value.value);
        }

        if (value.value_raw !== undefined) {
            return this.extractNumericLike(value.value_raw);
        }

        return null;
    },

    extractTemperatureEntries: function (state, preferCoolingLabels, showIstSollLabels) {
        const zoneMap = new Map();
        const sources = [
            { key: "temperature", slot: "actual" },
            { key: "targetTemperature", slot: "target" },
            { key: "coreTemperature", slot: "core" }
        ];

        for (const source of sources) {
            const sourceValue = state && state[source.key] !== undefined ? state[source.key] : null;
            if (!sourceValue || typeof sourceValue !== "object") {
                continue;
            }

            const sourceEntries = Array.isArray(sourceValue)
                ? sourceValue.map((item, index) => [String(index + 1), item])
                : Object.entries(sourceValue);

            for (const [entryKey, item] of sourceEntries) {
                if (!item || typeof item !== "object") {
                    continue;
                }

                const valueCandidate = item.value !== undefined ? item.value : item.value_raw;
                const normalized = this.normalizeTemperatureValue(valueCandidate);
                if (!normalized.text) {
                    continue;
                }

                const zoneLabel = this.resolveTemperatureZoneLabel(entryKey, item.zone, preferCoolingLabels);
                if (preferCoolingLabels && this.isPlaceholderCoolingZoneValue(zoneLabel, normalized.text)) {
                    continue;
                }

                const mapKey = this.sanitizeDisplayText(zoneLabel, "") || "_default";
                const current = zoneMap.get(mapKey) || {
                    zoneLabel: this.sanitizeDisplayText(zoneLabel, ""),
                    actual: "",
                    target: "",
                    core: "",
                    unit: ""
                };

                current[source.slot] = normalized.text;

                const unit = this.normalizeTemperatureUnit(item.unit);
                if (unit) {
                    current.unit = unit;
                } else if (!current.unit && normalized.numericLike) {
                    current.unit = "°C";
                }

                zoneMap.set(mapKey, current);
            }
        }

        const entries = [];

        for (const zoneData of zoneMap.values()) {
            const mainValue = zoneData.actual && zoneData.target
                ? zoneData.actual + "/" + zoneData.target
                : (zoneData.actual || zoneData.target || zoneData.core);

            if (!mainValue) {
                continue;
            }

            const zoneText = this.sanitizeDisplayText(zoneData.zoneLabel, "");
            const unitSuffix = zoneData.unit ? " " + zoneData.unit : "";
            const mainText = this.sanitizeDisplayText(mainValue + unitSuffix, "");

            if (!mainText) {
                continue;
            }

            let entryText = zoneText ? zoneText + " " + mainText : mainText;

            if (showIstSollLabels && !zoneText) {
                if (zoneData.actual && zoneData.target) {
                    entryText = "Ist/Soll " + zoneData.actual + "/" + zoneData.target + unitSuffix;
                } else if (zoneData.actual) {
                    entryText = "Ist " + zoneData.actual + unitSuffix;
                } else if (zoneData.target) {
                    entryText = "Soll " + zoneData.target + unitSuffix;
                } else if (zoneData.core) {
                    entryText = "Kern " + zoneData.core + unitSuffix;
                }
            }

            if (zoneData.core && zoneData.core !== mainValue && zoneData.actual && zoneData.target) {
                entries.push(entryText + " · Kern " + zoneData.core + unitSuffix);
                continue;
            }

            entries.push(entryText);
        }

        return entries;
    },

    normalizeTemperatureValue: function (valueCandidate) {
        if (Array.isArray(valueCandidate)) {
            const values = valueCandidate
                .map((entry) => this.normalizeSingleTemperatureValue(entry))
                .filter((entry) => !!entry.text);

            return {
                text: values.map((entry) => entry.text).join("/"),
                numericLike: values.length > 0 && values.every((entry) => entry.numericLike)
            };
        }

        return this.normalizeSingleTemperatureValue(valueCandidate);
    },

    normalizeSingleTemperatureValue: function (valueCandidate) {
        if (valueCandidate === undefined || valueCandidate === null) {
            return { text: "", numericLike: false };
        }

        if (typeof valueCandidate === "number") {
            if (this.isInvalidTemperatureRawValue(valueCandidate)) {
                return { text: "", numericLike: false };
            }

            return {
                text: this.formatTemperatureNumber(valueCandidate),
                numericLike: true
            };
        }

        if (typeof valueCandidate === "string") {
            const normalizedString = this.sanitizeDisplayText(valueCandidate, "");
            if (!normalizedString) {
                return { text: "", numericLike: false };
            }

            const numericPattern = /^-?\d+(?:[.,]\d+)?$/;
            if (numericPattern.test(normalizedString)) {
                const parsed = Number(normalizedString.replace(",", "."));
                if (!Number.isNaN(parsed)) {
                    if (this.isInvalidTemperatureRawValue(parsed)) {
                        return { text: "", numericLike: false };
                    }

                    return {
                        text: this.formatTemperatureNumber(parsed),
                        numericLike: true
                    };
                }
            }

            return { text: normalizedString, numericLike: false };
        }

        return { text: "", numericLike: false };
    },

    isInvalidTemperatureRawValue: function (value) {
        const num = Number(value);
        if (Number.isNaN(num)) {
            return false;
        }

        // Common Miele placeholder/sentinel values for unavailable temperatures.
        return num === -32768 || num === 32767;
    },

    formatTemperatureNumber: function (rawValue) {
        let value = Number(rawValue);

        if (Number.isNaN(value)) {
            return "";
        }

        // Miele sends many temperature values in centi-degrees (e.g. 400 => 4.00 °C).
        if (Math.abs(value) >= 100) {
            value = value / 100;
        }

        const rounded = Math.round(value * 10) / 10;
        const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
        return text.replace(".", ",");
    },

    isPlaceholderCoolingZoneValue: function (zoneLabel, valueText) {
        const zone = this.sanitizeDisplayText(zoneLabel, "").toLowerCase();
        const zoneNumberMatch = zone.match(/^zone\s+(\d+)$/);
        const zoneNumber = zoneNumberMatch ? Number(zoneNumberMatch[1]) : null;
        const isSecondaryZone = zone.includes("gefrier")
            || zone.includes("perfectfresh")
            || (typeof zoneNumber === "number" && !Number.isNaN(zoneNumber) && zoneNumber >= 2);

        if (!isSecondaryZone) {
            return false;
        }

        const compactValue = String(valueText || "")
            .replace(/\s+/g, "")
            .replace(/,/g, ".");

        return /^-?0(?:\.0+)?(?:\/-?0(?:\.0+)?)?$/.test(compactValue);
    },

    normalizeTemperatureUnit: function (unitValue) {
        const normalizedUnit = this.sanitizeDisplayText(unitValue, "").toLowerCase();

        if (!normalizedUnit) {
            return "";
        }

        if (normalizedUnit === "c" || normalizedUnit === "°c" || normalizedUnit === "celsius" || normalizedUnit === "celcius") {
            return "°C";
        }

        return this.sanitizeDisplayText(unitValue, "");
    },

    resolveTemperatureZoneLabel: function (key, zoneRaw, preferCoolingLabels) {
        const parsedZone = Number(zoneRaw);
        const zoneMap = {
            1: "Kühlteil",
            2: "Gefrierteil",
            3: "PerfectFresh",
            4: "Zone 4"
        };

        if (!Number.isNaN(parsedZone) && zoneMap[parsedZone]) {
            return zoneMap[parsedZone];
        }

        const normalizedKey = String(key || "").toLowerCase();

        if (preferCoolingLabels && /^\d+$/.test(normalizedKey)) {
            const indexAsZone = Number(normalizedKey);
            if (!Number.isNaN(indexAsZone) && zoneMap[indexAsZone]) {
                return zoneMap[indexAsZone];
            }
        }

        if (!preferCoolingLabels && /^\d+$/.test(normalizedKey)) {
            return "";
        }

        if (normalizedKey.includes("perfectfresh") || normalizedKey.includes("masterfresh") || normalizedKey.includes("dailyfresh")) {
            return "PerfectFresh";
        }

        if (normalizedKey.includes("freez") || normalizedKey.includes("gefrier")) {
            return "Gefrierteil";
        }
        if (normalizedKey.includes("cool") || normalizedKey.includes("fridge") || normalizedKey.includes("kuehl") || normalizedKey.includes("kühl")) {
            return "Kühlteil";
        }

        if (/^\d+$/.test(normalizedKey)) {
            return "Zone " + normalizedKey;
        }

        if (!normalizedKey) {
            return "";
        }

        return normalizedKey.charAt(0).toUpperCase() + normalizedKey.slice(1);
    },

    loadAvailableTypeIcons: function () {
        const iconsDir = path.join(__dirname, "Icons", "Miele");
        const icons = new Set();

        try {
            const files = fs.readdirSync(iconsDir, { withFileTypes: true });
            for (const entry of files) {
                if (!entry.isFile()) {
                    continue;
                }

                const match = entry.name.match(/^(\d+)\.png$/i);
                if (match) {
                    icons.add(match[1]);
                }
            }
        } catch (error) {
            this.debugLog(this.name + " could not read icon directory: " + error.message);
        }

        return icons;
    },

    resolveDeviceIconPath: function (typeRaw) {
        if (typeRaw === null || typeRaw === undefined || Number.isNaN(Number(typeRaw))) {
            return "/modules/MMM-MieleAtHome/Icons/Icon_000.png";
        }

        const typeString = String(typeRaw);
        if (this.availableTypeIcons && this.availableTypeIcons.has(typeString)) {
            return "/modules/MMM-MieleAtHome/Icons/Miele/" + typeString + ".png";
        }

        const fallbackMap = {
            "45": "31",
            "67": "31",
            "68": "21"
        };

        const mappedType = fallbackMap[typeString];
        if (mappedType && this.availableTypeIcons && this.availableTypeIcons.has(mappedType)) {
            return "/modules/MMM-MieleAtHome/Icons/Miele/" + mappedType + ".png";
        }

        return "/modules/MMM-MieleAtHome/Icons/Icon_000.png";
    },

    durationArrayToMinutes: function (durationValue) {
        if (!Array.isArray(durationValue) || durationValue.length < 2) {
            return null;
        }

        const hours = Number(durationValue[0]);
        const minutes = Number(durationValue[1]);

        if (Number.isNaN(hours) || Number.isNaN(minutes)) {
            return null;
        }

        return (hours * 60) + minutes;
    },

    supportsCapability: function (typeRaw, capabilityName, state, stateFieldName) {
        const capabilitySet = CAPABILITY_TYPES[capabilityName];

        if (state && stateFieldName && state[stateFieldName] !== undefined) {
            return true;
        }

        if (!capabilitySet) {
            return false;
        }

        const typeNumber = Number(typeRaw);
        if (Number.isNaN(typeNumber)) {
            return false;
        }

        return capabilitySet.has(typeNumber);
    },

    calculateProgressPercent: function (elapsedMinutes, remainingMinutes) {
        if (elapsedMinutes === null || remainingMinutes === null) {
            return null;
        }

        const total = elapsedMinutes + remainingMinutes;
        if (total <= 0) {
            return null;
        }

        return Math.max(0, Math.min(100, Math.round((elapsedMinutes / total) * 100)));
    },

    readStateFlag: function (state, candidateKeys) {
        for (const key of candidateKeys) {
            if (state[key] === undefined || state[key] === null) {
                continue;
            }

            return this.valueToBoolean(state[key]);
        }

        return false;
    },

    valueToBoolean: function (value) {
        if (typeof value === "boolean") {
            return value;
        }

        if (typeof value === "number") {
            return value > 0;
        }

        if (typeof value === "string") {
            const normalized = value.toLowerCase();
            if (["1", "true", "yes", "on", "open", "offen", "active"].includes(normalized)) {
                return true;
            }
            if (["0", "false", "no", "off", "closed", "geschlossen", "inactive"].includes(normalized)) {
                return false;
            }
            return false;
        }

        if (value && typeof value === "object") {
            if (value.value_raw !== undefined) {
                return this.valueToBoolean(value.value_raw);
            }
            if (value.value_localized !== undefined) {
                return this.valueToBoolean(this.localizedValue(value.value_localized));
            }
        }

        return false;
    },

    extractDoorOpen: function (doorState, doorLabel) {
        if (typeof doorState === "boolean") {
            return doorState;
        }

        if (typeof doorState === "number") {
            if (doorState === 0) {
                return false;
            }
            if (doorState === 1) {
                return true;
            }
        }

        if (doorState && doorState.value_raw !== undefined) {
            const raw = Number(doorState.value_raw);
            if (!Number.isNaN(raw)) {
                if (raw === 0) {
                    return false;
                }
                if (raw === 1) {
                    return false;
                }
                if (raw === 2) {
                    return true;
                }
            }
        }

        if (doorState && doorState.value !== undefined) {
            const valueDoor = this.valueToBoolean(doorState.value);
            if (valueDoor === true || valueDoor === false) {
                return valueDoor;
            }
        }

        if (doorState && doorState.value_localized !== undefined) {
            const localizedDoor = this.localizedValue(doorState.value_localized);
            const localizedGuess = this.extractDoorOpen(null, localizedDoor);
            if (localizedGuess === true || localizedGuess === false) {
                return localizedGuess;
            }
        }

        const label = String(doorLabel || "").toLowerCase();
        if (label.includes("offen") || label.includes("open")) {
            return true;
        }
        if (label.includes("geschlossen") || label.includes("closed")) {
            return false;
        }

        return null;
    },

    isDeviceOn: function (statusRaw, statusText, typeRaw) {
        if (statusRaw !== null) {
            return !STATUS_OFF.has(Number(statusRaw));
        }

        if (/\b(bereit|standby)\b/i.test(String(statusText || "")) && this.isReadyStatePoweredType(typeRaw)) {
            return true;
        }

        return !this.isOffText(statusText);
    },

    // Fallback without a status code. Matches whole words, because "Pause" contains "aus".
    isOffText: function (statusText) {
        return /\b(aus|ausgeschaltet|off|idle|bereit)\b/i.test(String(statusText || ""));
    },

    isReadyStatePoweredType: function (typeRaw) {
        const poweredReadyTypes = new Set([
            1, 2, 7, 12, 13, 14, 15, 16, 17, 18, 19, 20, 23, 24, 25, 27, 31, 32, 33, 34, 45, 67
        ]);
        const typeNumber = Number(typeRaw);

        if (Number.isNaN(typeNumber)) {
            return false;
        }

        return poweredReadyTypes.has(typeNumber);
    },

    isDeviceActive: function (statusText, programText, remainingMinutes, statusRaw) {
        if (typeof statusRaw === "number" && STATUS_ACTIVE.has(statusRaw)) {
            return true;
        }

        const normalizedStatus = String(statusText || "").toLowerCase();
        if (normalizedStatus.includes("running") || normalizedStatus.includes("laeuft") || normalizedStatus.includes("läuft") || normalizedStatus.includes("aktiv") || normalizedStatus.includes("betrieb")) {
            return true;
        }

        if (typeof remainingMinutes === "number" && remainingMinutes > 0) {
            return true;
        }

        const normalizedProgram = String(programText || "").trim().toLowerCase();
        if (normalizedProgram && normalizedProgram !== "-" && normalizedProgram !== "none") {
            return true;
        }

        return false;
    },

    isProgramFinished: function (programText) {
        const value = String(programText || "").trim().toLowerCase();
        if (!value) {
            return false;
        }

        return value.includes("vorgang beendet") || value.includes("beendet") || value.includes("finished") || value.includes("complete");
    },

    localizedValue: function (value) {
        if (!value) {
            return "";
        }

        if (typeof value === "string") {
            return value;
        }

        if (typeof value !== "object") {
            return String(value);
        }

        const language = this.config && this.config.language ? this.config.language : "de";
        return value[language] || value.en || value.de || Object.values(value)[0] || "";
    },

    extractTemperature: function (tempObj) {
        if (!tempObj || typeof tempObj !== "object") {
            return "";
        }

        const entries = Array.isArray(tempObj)
            ? tempObj.map((item, index) => [String(index + 1), item])
            : Object.entries(tempObj);

        for (const [, item] of entries) {
            if (!item || typeof item !== "object") {
                continue;
            }

            const valueCandidate = item.value !== undefined ? item.value : item.value_raw;
            const normalized = this.normalizeTemperatureValue(valueCandidate);
            if (!normalized.text) {
                continue;
            }

            const unit = this.normalizeTemperatureUnit(item.unit);
            const unitSuffix = unit ? " " + unit : (normalized.numericLike ? " °C" : "");
            return this.sanitizeDisplayText(normalized.text + unitSuffix, "");
        }

        return "";
    },

    formatRemainingTime: function (remainingTime) {
        if (!Array.isArray(remainingTime) || remainingTime.length < 2) {
            return "";
        }

        const hours = Number(remainingTime[0]);
        const minutes = Number(remainingTime[1]);

        if (Number.isNaN(hours) || Number.isNaN(minutes)) {
            return "";
        }

        if (hours <= 0 && minutes <= 0) {
            return "";
        }

        return String(hours).padStart(2, "0") + ":" + String(minutes).padStart(2, "0");
    },

    resolveStatusClass: function (statusRaw, statusText, hasFailure, isOn) {
        if (hasFailure) {
            return "error";
        }

        if (statusRaw !== null) {
            const code = Number(statusRaw);
            if (code === STATUS_FAILURE) {
                return "error";
            }
            if (code === STATUS_PAUSED) {
                return "paused";
            }
            if (STATUS_RUNNING.has(code)) {
                return "running";
            }
            return isOn ? "unknown" : "idle";
        }

        const value = String(statusText || "").toLowerCase();

        if (value.includes("paus")) {
            return "paused";
        }

        if (["running", "in use", "in betrieb", "laeuft", "läuft", "aktiv"].some((text) => value.includes(text))) {
            return "running";
        }

        if (["fehler", "error", "failure", "störung", "stoerung"].some((text) => value.includes(text))) {
            return "error";
        }

        return isOn ? "unknown" : "idle";
    },

    buildAuthorizationUrl: function () {
        const scopeList = Array.isArray(this.config.oauthScopes) && this.config.oauthScopes.length > 0
            ? this.config.oauthScopes
            : ["openid", "mcs_thirdparty_read"];

        const params = new URLSearchParams({
            response_type: "code",
            client_id: this.config.client_ID,
            redirect_uri: this.config.redirectUri,
            scope: scopeList.join(" ")
        });

        return AUTHORIZATION_URL + "?" + params.toString();
    },

    exchangeAuthorizationCode: async function (authorizationCode) {
        return this.postForm(TOKEN_URL, {
            grant_type: "authorization_code",
            client_id: this.config.client_ID,
            client_secret: this.config.client_Secret,
            code: authorizationCode,
            redirect_uri: this.config.redirectUri
        });
    },

    refreshAccessToken: async function (refreshToken) {
        return this.postForm(TOKEN_URL, {
            grant_type: "refresh_token",
            client_id: this.config.client_ID,
            client_secret: this.config.client_Secret,
            refresh_token: refreshToken
        });
    },

    refreshLegacyAccessToken: async function (refreshToken) {
        return this.postForm(LEGACY_TOKEN_URL, {
            grant_type: "refresh_token",
            client_id: this.config.client_ID,
            client_secret: this.config.client_Secret,
            refresh_token: refreshToken,
            scope: "mcs_thirdparty_read",
            vg: this.config.vg || "de-DE"
        });
    },

    requestLegacyPasswordToken: async function () {
        return this.postForm(LEGACY_TOKEN_URL, {
            grant_type: "password",
            username: this.config.userName,
            password: this.config.password,
            client_id: this.config.client_ID,
            client_secret: this.config.client_Secret,
            scope: "mcs_thirdparty_read",
            vg: this.config.vg || "de-DE"
        });
    },

    temporaryError: function (message) {
        const error = new Error(message);
        error.isTemporary = true;
        return error;
    },

    postForm: function (url, formBody) {
        return new Promise((resolve, reject) => {
            const body = new URLSearchParams(formBody).toString();
            const urlObj = new URL(url);

            const req = https.request({
                protocol: urlObj.protocol,
                hostname: urlObj.hostname,
                port: urlObj.port || 443,
                path: urlObj.pathname + urlObj.search,
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Content-Length": Buffer.byteLength(body),
                    "Accept": "application/json"
                }
            }, (res) => {
                let responseData = "";

                res.on("data", (chunk) => {
                    responseData += chunk;
                });

                res.on("end", () => {
                    let parsed;
                    try {
                        parsed = responseData ? JSON.parse(responseData) : {};
                    } catch {
                        reject(this.temporaryError("Token endpoint returned invalid JSON"));
                        return;
                    }

                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        resolve(parsed);
                        return;
                    }

                    const errorMessage = parsed.error_description || parsed.error || ("HTTP " + res.statusCode);
                    const err = new Error("Token request failed: " + errorMessage);
                    err.statusCode = res.statusCode;
                    // 4xx means that Miele refused the credentials, except for timeouts and rate limits.
                    err.isRejected = res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 408 && res.statusCode !== 429;
                    err.isTemporary = !err.isRejected;
                    reject(err);
                });
            });

            req.on("error", (error) => reject(this.temporaryError(error.message)));
            req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error("Miele did not answer in time")));
            req.write(body);
            req.end();
        });
    },

    readTokenFile: async function () {
        try {
            if (!fs.existsSync(this.tokenFile)) {
                return null;
            }
            const raw = await fs.promises.readFile(this.tokenFile, "utf8");
            if (!raw.trim()) {
                return null;
            }
            const token = JSON.parse(raw);

            if (!token.expires_at && token.expires_in) {
                const stat = await fs.promises.stat(this.tokenFile);
                const safetyWindowSeconds = 120;
                const derivedExpiresAt = stat.mtimeMs + Math.max(0, (Number(token.expires_in) - safetyWindowSeconds)) * 1000;
                token.expires_at = Math.floor(derivedExpiresAt);
            }

            return token;
        } catch (error) {
            Log.error(this.name + " failed reading token file: " + error.message);
            return null;
        }
    },

    isTokenValid: function (tokenData) {
        if (!tokenData || !tokenData.access_token) {
            return false;
        }

        if (!tokenData.expires_at) {
            return false;
        }

        const now = Date.now();
        return Number(tokenData.expires_at) > (now + 60 * 1000);
    },

    saveToken: async function (tokenResponse, source) {
        const now = Date.now();
        const expiresIn = Number(tokenResponse.expires_in) || 0;
        const tokenToSave = {
            ...tokenResponse,
            token_source: source,
            obtained_at: now,
            expires_at: expiresIn > 0 ? now + Math.max(0, (expiresIn - 120)) * 1000 : null
        };

        try {
            await this.writeTokenFile(this.tokenFile, tokenToSave);
        } catch (error) {
            const isPermissionError = error && (error.code === "EACCES" || error.code === "EPERM");
            if (!isPermissionError) {
                throw error;
            }

            const fallbackCandidates = this.getTokenFileCandidates().filter((filePath) => filePath !== this.tokenFile);
            const fallbackPath = await this.selectTokenFilePath(fallbackCandidates);
            Log.log(this.name + " token path not writable (" + this.tokenFile + "), using fallback: " + fallbackPath);
            this.tokenFile = fallbackPath;
            await this.writeTokenFile(this.tokenFile, tokenToSave);
        }

        this.debugLog(this.name + " token saved to " + this.tokenFile);

        return tokenToSave;
    }
});